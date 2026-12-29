import { codexTerminalScopeAllows } from '@haive/shared/cli-auth-state';
import {
  drainCodexPublications,
  CODEX_ACCOUNT_CHANGED,
  CODEX_INVALID_LOGIN,
  CODEX_LOGIN_REQUIRED,
  invalidPermanentLogin,
  CODEX_AUTH_MAX_BYTES,
  CODEX_AUTH_MAX_DEPTH,
  withinCodexAuthDepth,
  type CodexAuthLimits,
  codexPublicationCheck,
  lockCodexLoginForPublication,
  CODEX_LOGIN_BUSY,
  codexHelperLabels,
  liveCodexClaims,
  type CodexLogin,
  type CodexScope,
  CodexLoginBusyError,
  ensureCodexCredentials,
  mirrorCodexCredentials,
} from './codex-credentials.js';
import { watchSupersededRun } from '../queues/cli-exec/run-superseded.js';
import {
  USER_SETTINGS_READER,
  USER_SETTINGS_WRITER,
  geminiUserSettingsError,
  GEMINI_SETTINGS_READ_LIMIT,
  withGeminiSettingsLock,
} from './gemini-settings.js';
import {
  VOLUME_TEXT_READER,
  MCP_MARKER_READER,
  MCP_MARKER_READ_LIMIT,
} from './volume-file-reader.js';
import { SANDBOX_CORE_IMAGE } from './image-composer.js';
import { locks } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { schema, type CliAuthLock, type Database } from '@haive/database';
import { serializeError } from '@haive/shared/logger';
import { cliAuthSetWhere, cliAuthScope } from '@haive/shared/cli-auth-state';
import {
  loginDestinations,
  CLI_PROVIDER_LIST,
  cliAuthTaskVolumeName,
  getCliProviderMetadata,
  logger,
  resolveCliAuthUserVolumeName,
} from '@haive/shared';
import type { AuthMode, CliProviderName } from '@haive/shared';
import {
  defaultDockerRunner,
  type DockerRunner,
  type DockerVolumeOpResult,
  type DockerVolumeMount,
} from './docker-runner.js';
import { expandTildeToSandbox } from './cli-auth-volume.js';
import {
  acceptsMcpServerName,
  buildMcpAddArgv,
  managedMcpServerNames,
  type McpServerSpec,
} from './mcp-config.js';
import { SANDBOX_GID, SANDBOX_UID } from './sandbox-identity.js';
import { forgetGeminiSettings } from './gemini-settings.js';
import { ensureSandboxCoreImage } from './sandbox-core-image.js';
import { SANDBOX_USER, SANDBOX_USER_HOME } from './sandbox-runner.js';
import { CLI_CREDENTIAL_FILES } from '../usage-window/credential-files.js';
import {
  readVolumeFile,
  VOLUME_FILE_ABSENT_EXIT,
  VOLUME_FILE_NON_REGULAR_EXIT,
  NonRegularVolumeFileError,
  VolumeFileLimitError,
} from '../usage-window/token-source.js';
import { shellQuote } from './shell-quote.js';
import { waitForCliAuthLock } from './cli-auth-lock.js';
import {
  coversDestinations,
  keepsVolumeLogin,
  labelledDestinations,
  LOGIN_DESTINATIONS_LABEL,
  needsLabelCheck,
  withholdsLogin,
} from './login-destinations.js';
import { CliLoginRequiredError, CliAuthRetryableError } from './cli-auth-errors.js';
import { parseGrokAuthFile } from '../cli-adapters/grok-oauth.js';
import {
  GROK_REFRESH_FENCE_FILE,
  grokRefreshFingerprint,
} from '../usage-window/grok-refresh-fence.js';

export interface ProviderAuthCtx {
  userId: string;
  providerId: string;
  providerName: CliProviderName;
  authMode: AuthMode;
  isolateAuth: boolean;
  /** Docker-owned baseline; refresh and harvest never advance this. */
  volumeLoginId?: string;
  volumeLoginAt?: Date;
  /** Where the row connects; set only for a CLI that keeps its login in its volumes. */
  destinations?: string[];
}

function userVolumeForCtx(ctx: ProviderAuthCtx, idx: number): string {
  return resolveCliAuthUserVolumeName(ctx, idx);
}

/** The `rtk init -g` arguments for one provider and the agent its hooks run `rtk hook` for, or
 *  `undefined` when rtk has no mode for it (amp is not in rtk's agent list, so the
 *  project-level RTK.md + AGENTS.md @-ref written by step 07 is its only integration).
 *
 *  Whole argument lists rather than one mode flag, because `--auto-patch` is NOT universal
 *  and pretending it was is what broke this. MEASURED against rtk 0.37.2 and again against
 *  1.0.1 in the sandbox image, each combination run against a scratch HOME, with the same
 *  results on both:
 *
 *    `-g --auto-patch`            exit 0  writes ~/.claude/{RTK.md,settings.json,CLAUDE.md}
 *    `-g --auto-patch --gemini`   exit 0  writes ~/.gemini/{GEMINI.md,hooks/,settings.json}
 *    `-g --gemini`                exit 0  but PROMPTS for the settings.json patch, and the
 *                                        helper has no tty, so the hook is never registered
 *    `-g --auto-patch --codex`    exit 1  "--codex cannot be combined with --auto-patch"
 *    `-g --codex`                 exit 0  writes ~/.codex/{RTK.md,AGENTS.md}, and from 1.0
 *                                        hooks.json, a PreToolUse hook on `rtk hook codex`
 *
 *  `--auto-patch` patches Claude Code's settings.json, and `--codex` is documented as "no
 *  Claude hook patching", so rtk rejects the pair outright — codex had been asking for both
 *  since this was written and rtk never ran for it. It is REQUIRED for the other two, which
 *  otherwise stop at an interactive prompt nothing can answer.
 *
 *  From 1.0 codex's shell commands are rewritten as well: codex 0.152 runs that hooks.json (its
 *  `hooks` feature is stable and on), and Haive runs codex with
 *  `--dangerously-bypass-approvals-and-sandbox`, so the rewrite raises no approval. Gemini's hook
 *  answers `ask_user` from 1.0 where 0.37.2 answered `allow`; gemini's hook aggregator counts only
 *  `ask` as asking, so the command still runs. A task whose own image runs an rtk without the
 *  hook its CLI calls has rtk taken back out of its volume instead (`imageRunsRtkHook`).
 *
 *  `ollama` sits with the claude family because it IS the claude binary pointed at another
 *  endpoint (see docs/architecture/cli-adapters.md) and its authConfigPaths are `~/.claude`,
 *  the same mount rtk writes into for the rest of them. It was the one family member missing here, so it had
 *  been silently skipped. `grok` and `antigravity` stay out: rtk has an `--agent antigravity`
 *  mode, but where it writes has not been measured against antigravity's own
 *  `~/.gemini/antigravity-cli` mount, and a guess here writes into a live auth volume. */
function rtkInitFor(
  providerName: CliProviderName,
): { args: string[]; hookAgent: string } | undefined {
  switch (providerName) {
    case 'claude-code':
    case 'zai':
    case 'ollama':
    case 'muse':
    case 'openrouter':
      return { args: ['--auto-patch'], hookAgent: 'claude' };
    case 'gemini':
      return { args: ['--gemini', '--auto-patch'], hookAgent: 'gemini' };
    case 'codex':
      return { args: ['--codex'], hookAgent: 'codex' };
    case 'amp':
      return undefined;
    default:
      return undefined;
  }
}

const log = logger.child({ module: 'task-auth-volume' });

const HELPER_IMAGE = process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE;
const READY_MARKER = '.haive-ready';
/** Fingerprint of the USER volume this task's copy was taken from, written into the task
 *  volume at populate time and re-checked on every reuse. Absent on a volume populated before
 *  this existed, which ordinarily reads as "fresh". Grok's strict lineage check instead
 *  retains and refuses a credential with no baseline; no marker is backfilled. */
const SOURCE_MARKER = '.haive-source';
/** Docker-owned identity: sandbox writers cannot alter a volume label. */
const AUTH_SOURCE_LABEL = 'haive.auth-source';
/** Set on a task volume created for a CLI whose agent containers only get a private copy. A gemini
 *  one without it may hold planted hooks or settings, so it is rebuilt from the login volume. */
const AUTH_HOME_LABEL = 'haive.auth-home';
const AUTH_HOME_PRIVATE_COPY = 'private-copy';
/** Gemini runs hooks, MCP servers, extensions and `.env` from its home, the claude binary loads
 *  settings hooks, agents and plugins from its own, and agy keeps plugins and an executable shim
 *  there, so their agent containers get a copy of the volume (see
 *  DockerVolumeMount.privateCopy). Task and repository terminals of these CLIs get the same private
 *  copy. */
export function usesPrivateAuthCopy(providerName: CliProviderName): boolean {
  return (
    providerName === 'gemini' ||
    providerName === 'antigravity' ||
    getCliProviderMetadata(providerName).defaultExecutable === 'claude'
  );
}
function authSourceIdentity(ctx: ProviderAuthCtx, idx: number): string {
  return JSON.stringify({
    version: 1,
    userVolume: userVolumeForCtx(ctx, idx),
    authMode: ctx.authMode,
    isolateAuth: ctx.isolateAuth,
    ...(ctx.providerName === 'grok'
      ? { volumeLoginId: ctx.volumeLoginId ?? NO_SOURCE_SENTINEL }
      : {}),
  });
}

/** Read the pre-version label as the known v0 shape. New labels explicitly name v1.
 * Extra fields and JSON key order do not change the source contract. */
function authSourceLabelRefusal(label: string | undefined, expected: string): string | null {
  if (!label) return 'source_identity_mismatch';
  try {
    const parsed: unknown = JSON.parse(label);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return 'source_identity_mismatch';
    const source = parsed as Record<string, unknown>;
    if ('version' in source && source.version !== 1) return 'unsupported_source_version';
    const wanted = JSON.parse(expected) as Record<string, unknown>;
    return ['userVolume', 'authMode', 'isolateAuth'].every((key) => source[key] === wanted[key])
      ? null
      : 'source_identity_mismatch';
  } catch {
    return 'source_identity_mismatch';
  }
}

// Copies may survive many harvest ticks. Warn once per refusal in this worker process
// (once total for an unlabeled copy), forgetting on recreation or ordinary task cleanup.
const warnedAuthCopies = new Map<string, Set<string>>();
function warnAuthCopyOnce(
  taskVol: string,
  reason: string,
  fields: Record<string, unknown>,
  message: string,
  onceKey = reason,
): void {
  const reasons = warnedAuthCopies.get(taskVol) ?? new Set<string>();
  if (reasons.has(onceKey)) return;
  reasons.add(onceKey);
  warnedAuthCopies.set(taskVol, reasons);
  log.warn({ ...fields, taskVol, reason }, message);
}
/** Strict provider-update/sign-out audits first exist in commit 1f1064268 (#1058).
 * Earlier tasks have an unobservable scope-change window; absent rows prove nothing. */
const LEGACY_AUTH_AUDIT_FLOOR = new Date('2026-11-10T16:04:55Z');
/** Recorded in {@link SOURCE_MARKER} when the volume was populated with NO source at all —
 *  an api-key provider row, or a CLI the user had not logged into yet.
 *
 *  It has to be written, and it has to be distinguishable from an ABSENT marker. Absent means
 *  "populated before this existed" and is read as fresh, so that a deploy invalidates nothing
 *  in flight. Without the sentinel an empty volume is indistinguishable from that, and stays
 *  "fresh" forever — so a task that later gains credentials (the user logs in, or the row is
 *  switched to a subscription) would keep mounting the empty snapshot and keep failing. Four
 *  characters, where a real fingerprint is 32 hex, so the two can never collide. */
const NO_SOURCE_SENTINEL = 'none';

/** What the readiness probe concluded. `source_moved` is separated from `not_ready` because
 *  the two are repaired the same way but mean different things, and only one of them is a
 *  fault: a half-built volume versus credentials that have since been refreshed. */
type VolumeReadiness = 'ready' | 'not_ready' | 'source_moved' | 'recovery_required';

/** Stable code of the warning for a Grok auth.json that cannot be read while no refresh fence
 *  is set. Consumers key on this code, never on the message. */
const GROK_REFRESH_UNTRACKED = 'grok_refresh_untracked';

/** Called only when `parseGrokAuthFile` returned null for the user volume's auth.json. With no
 *  fence there is nothing the copy could be compared with, so refusing protects nothing and
 *  only blocks the login; with a fence the copy cannot be shown unspent, so it stays refused. */
async function admitUnreadableGrokCredential(
  ctx: ProviderAuthCtx,
  taskId: string,
  userVol: string,
  taskVol: string,
  runner: DockerRunner,
): Promise<void> {
  const fence = await readAuthFile(userVol, GROK_REFRESH_FENCE_FILE, runner);
  if (fence && fence !== 'none') throw new CliAuthRetryableError('cli_auth_probe_unknown');
  warnAuthCopyOnce(
    taskVol,
    GROK_REFRESH_UNTRACKED,
    { taskId, providerId: ctx.providerId },
    'Grok credential file is unreadable; token refresh is not tracked for this copy',
  );
}

class GrokCopyRecoveryError extends CliLoginRequiredError {
  constructor(ctx: ProviderAuthCtx) {
    super(
      'Grok credentials cannot be safely reused. Log in to Grok from the Haive providers page and retry. Existing recovery copies are preserved.',
      { type: 'cli_login_required', providerId: ctx.providerId, providerName: 'grok' },
      'grok_login_required',
    );
  }
}

/** Exit code from the readiness probe for a volume that IS ready but whose source has moved
 *  on. Distinct from 1 (not ready) because the log lines differ and the distinction is the
 *  whole point: one is a half-built volume, the other is stale credentials. */
const VOLUME_SOURCE_MOVED_EXIT = 2;
const VOLUME_RECOVERY_REQUIRED_EXIT = 3;

/** Emit a stable fingerprint of a mounted directory's contents.
 *
 *  Hashes path + CONTENT. The obvious cheaper form — name, size and mtime via `stat -c '%n %s
 *  %Y'` — is what this had, and `%Y` is whole SECONDS: a credential rewritten in the same
 *  second at the same length is the normal shape of a fixed-size token replacement, and it
 *  fingerprinted identically, so the refresh this exists for would not fire. Subsecond `%y`
 *  would close that particular hole; content closes the question. These are a handful of small
 *  JSON files, the hash never leaves the helper container, and `cp -a` copies bytes, so the
 *  two sides still agree by construction.
 *
 *  `md5sum` prints `<hash>  <path>`, which is why one pass yields both halves. Both sides mount
 *  the source at the SAME target, so the paths line up; `LC_ALL=C` because a locale-dependent
 *  sort order would make the fingerprint host-dependent. */
/** The credential file this provider REFRESHES IN PLACE on the volume at `idx`, or null when
 *  there is none to single out. `CLI_CREDENTIAL_FILES` is already the registry of exactly
 *  that, and reusing it is the point: its own header warns that a blanket read of the volume
 *  sweeps in per-task mutations, which is the same mistake in the other direction. */
function credentialRelPath(providerName: CliProviderName, idx: number): string | null {
  const file = CLI_CREDENTIAL_FILES[providerName];
  return file && file.authPathIdx === idx ? file.relPath : null;
}

// Read one byte past the limit before trimming or parsing, including on admission.
function readAuthFile(
  volume: string,
  path: string,
  runner: DockerRunner,
  maxBytes = CODEX_AUTH_MAX_BYTES,
) {
  return readVolumeFile(volume, path, runner, { throwOnFailure: true, maxBytes });
}

const AUTH_TOO_LARGE = 91;
const AUTH_STAT_FAILED = 92;
const TASK_AUTH_TOO_LARGE = 93;

// The caller may have checked an earlier version of this file in another container.
function checkAuthSize(path: string, maxBytes = CODEX_AUTH_MAX_BYTES, exit = AUTH_TOO_LARGE) {
  const file = shellQuote(path);
  return `if [ -f ${file} ]; then size=$(stat -Lc %s -- ${file}) || exit ${AUTH_STAT_FAILED}; [ "$size" -le ${maxBytes} ] || exit ${exit}; fi`;
}

// Reject links before stat follows them, and other non-files before hashing or copying.
function checkGrokFileType(path: string): string {
  const file = shellQuote(path);
  return `if [ -L ${file} ] || { [ -e ${file} ] && [ ! -f ${file} ]; }; then exit ${VOLUME_FILE_NON_REGULAR_EXIT}; fi`;
}

function checkGrokTaskFile(path: string): string {
  return [
    checkGrokFileType(path),
    checkAuthSize(path, CODEX_AUTH_MAX_BYTES, TASK_AUTH_TOO_LARGE),
  ].join('\n');
}

/** Sentinel for a credential file that is not there. Stable, and distinct from any hash, so a
 *  credential APPEARING later reads as a change and the snapshot is rebuilt. */
const CREDENTIAL_ABSENT = 'absent';

function sourceFingerprintSh(dir: string, relPath: string | null): string {
  // Narrowed to the credential wherever the registry names one. A whole-directory hash calls
  // any write a credential change, and these volumes are written by things that are not:
  // opening a Codex terminal merges MCP servers into the user volume's
  // `~/.codex/config.toml`. That reported `source_moved`, and the recopy that followed would
  // replace a task's OWN rotated credential with the user volume's older one — turning a
  // working task into an authentication failure, which is the exact opposite of the point.
  if (relPath) {
    const f = `${dir}/${relPath}`;
    return `[ -f '${f}' ] && md5sum '${f}' | cut -c1-32 || echo '${CREDENTIAL_ABSENT}'`;
  }
  return (
    `find ${dir} -type f ! -name '${READY_MARKER}' ! -name '${SOURCE_MARKER}' ` +
    // `-exec ... +` and not `... \;`: this is a TS template literal, where a single-backslash
    // escape does not survive, and a BARE `;` would read to the shell as a command separator
    // that silently truncates the pipeline. `+` needs no escape at all.
    `-exec md5sum {} + 2>/dev/null | LC_ALL=C sort | md5sum | cut -c1-32`
  );
}
const HELPER_TIMEOUT_MS = 60_000;
const VOLUME_READY_POLL_MS = 1_500;
// A concurrent sibling agent's populate helper finishes well within this; bounded so a
// genuinely-stale volume still gets recreated promptly.
const VOLUME_READY_MAX_WAIT_MS = 30_000;
const VOLUME_REMOVE_RETRIES = 5;

/**
 * Fan-out agents share one writable auth volume per (task, CLI). Coalesce the
 * preparation writes inside this worker process: without this, twelve sibling
 * invocations can simultaneously create/copy the volume and run RTK / MCP
 * writers as root while another sibling is already starting the CLI. The
 * measured result was an intermittently root-owned config.toml and four
 * `Permission denied` terminals in one plan wave.
 *
 * Separate maps keep the phases ordered by their callers while coalescing each
 * identical phase. This applies to provider metadata, never a particular CLI's
 * file layout.
 */
const ensureVolumeRuns = new Map<string, Promise<void>>();
// Pending cohorts cannot write the copy yet. Mark a cohort admitted BEFORE its
// preparation tail releases, so a subsequent retirement sees its durable run.
const authAdmissionGroups = new Map<
  string,
  { taskKey: string; active: boolean; ids: Set<string> }
>();
// Runs handed a task copy, by invocation id. Each mounts it only later.
const copyHolders = new Map<string, { taskKey: string; destinations: readonly string[] }>();
const rtkSeedRuns = new Map<string, Promise<boolean>>();
const cliMcpMergeRuns = new Map<string, Promise<CliMcpMergeResult>>();
const geminiMcpMergeRuns = new Map<string, Promise<boolean>>();
const mcpFileWriteRuns = new Map<string, Promise<boolean>>();

/**
 * Tail of the in-flight chain for one preparation SCOPE, i.e. one file in one task's volume.
 *
 * The coalescing below keys on scope + IDENTITY, which dedupes a fan-out's identical siblings
 * but leaves two DIFFERENT surfaces free to run their helper containers against the same file
 * at the same time. That used to cost only a wrong surface; with `toolProfile: 'none'` clearing
 * a volume it costs interleaved writes to a file another invocation is about to read. Ordering
 * them is not the same as choosing the order — the later WRITE still wins, which is why the
 * step-summary pass is kept out of MCP resolution entirely rather than raced with.
 */
const authPreparationLocks = new Map<string, Promise<unknown>>();

/** Run `fn` after every preparation already queued for `scope`, whatever their outcomes. */
function withScopeLock<T>(scope: string, fn: () => Promise<T>, deferIfBusy = false): Promise<T> {
  // Identical siblings have already joined the same promise. Only a
  // different writer to this copy needs to yield the invocation slot.
  if (deferIfBusy && authPreparationLocks.has(scope))
    return Promise.reject(new CodexLoginBusyError());
  const prev = authPreparationLocks.get(scope) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  authPreparationLocks.set(scope, tail);
  void tail.finally(() => {
    if (authPreparationLocks.get(scope) === tail) authPreparationLocks.delete(scope);
  });
  return run;
}

function coalesceAuthPreparation<T>(
  runs: Map<string, Promise<T>>,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const existing = runs.get(key);
  if (existing) return existing;
  let tracked: Promise<T>;
  tracked = work().finally(() => {
    if (runs.get(key) === tracked) runs.delete(key);
  });
  runs.set(key, tracked);
  return tracked;
}

/**
 * What each preparation slot has already been APPLIED with: `scope` (task + provider +
 * phase) -> the identity of the last preparation that SUCCEEDED there.
 *
 * Coalescing alone dedupes only CONCURRENT calls — the map entry is dropped when the
 * promise settles — and a fan-out dispatches its agents seconds apart, so each sibling
 * re-ran an identical root helper against a volume its predecessors were already reading.
 * MEASURED on a 7-agent discovery fan-out: 6 rtk seeds and 6 MCP merges, one of which
 * overlapped an agent's codex boot and killed it with `config.toml: Permission denied`.
 *
 * LAST-applied, not ever-seen: {@link mergeCliMcpIntoTaskVolume} RECONCILES (it removes
 * every marker name and reserved Haive name and re-adds the current set), so a surface that goes
 * 4 -> 2 -> 4 must run all three times. An ever-seen cache would skip the third and leave
 * the volume holding the wrong set.
 *
 * In-process, like the coalescing above and for the same reason: one worker owns a task
 * (compose pins `container_name`, no replicas, and usage-poll/pr-poll already depend on
 * it). A restart empties this and costs one extra helper run — the safe direction.
 * Cleared per task by {@link clearTaskAuthPreparationState}.
 */
const appliedAuthPreparations = new Map<string, string>();

/** Coalesce like {@link coalesceAuthPreparation}, and additionally SKIP a preparation whose
 *  exact identity is the one already applied to that slot. `work` reports whether it
 *  actually applied: a best-effort helper that logged and returned changed nothing, so the
 *  slot is forgotten rather than recorded and the next caller tries again.
 *  Resolves to whether the slot holds this identity, for every caller coalesced onto one run. */
async function applyAuthPreparationOnce<T = boolean>(
  runs: Map<string, Promise<T>>,
  scope: string,
  key: string,
  work: () => Promise<T>,
  success: T = true as T,
  isApplied: (result: T) => boolean = (result) => result === true,
): Promise<T> {
  if (appliedAuthPreparations.get(scope) === key) return success;
  return coalesceAuthPreparation(runs, `${scope}|${key}`, () =>
    withScopeLock(scope, async () => {
      // Re-checked INSIDE the lock: an identical preparation may have been applied while
      // this one waited, which is the whole point of queueing behind it.
      if (appliedAuthPreparations.get(scope) === key) return success;
      appliedAuthPreparations.delete(scope);
      const applied = await work();
      if (isApplied(applied)) appliedAuthPreparations.set(scope, key);
      else appliedAuthPreparations.delete(scope);
      return applied;
    }),
  );
}

/** Forget applied-preparation slots whose volume no longer holds what they recorded.
 *
 *  Called from two places, and the difference matters. The task-end funnel passes no provider:
 *  every applied identity for the task is forgotten. A volume RECREATE passes the provider
 *  and only that provider's identities are dropped. Neither clears in-flight locks: a sibling
 *  may still be queued on a scope's lock, and removing the lock mid-flight would let its
 *  preparation run concurrently with the next one, which is the whole thing the lock exists to
 *  stop. withScopeLock removes each lock when its own tail settles.
 *
 *  Scopes are `taskId|provider|phase` for exactly this reason: a per-provider prefix is then
 *  an exact match rather than a substring search over four differently-shaped keys.
 *
 *  Without the recreate call, refreshed credentials cost a task its tooling: the copy helper
 *  replaces the volume, the rtk seed and every MCP write still read their prior identity from
 *  this map and SKIP, and the agent that follows runs against a volume where those files no
 *  longer exist. The identities are dropped rather than re-applied here because each writer
 *  already re-applies itself on the next invocation that needs it. */
export function clearTaskAuthPreparationState(taskId: string, providerName?: string): void {
  if (!providerName) {
    for (const [id, held] of copyHolders)
      if (held.taskKey.startsWith(`${taskId}:`)) copyHolders.delete(id);
  }
  const prefix = providerName ? `${taskId}|${providerName}|` : `${taskId}|`;
  for (const scope of appliedAuthPreparations.keys()) {
    if (scope.startsWith(prefix)) appliedAuthPreparations.delete(scope);
  }
  if (!providerName || providerName === 'gemini') forgetGeminiSettings(taskId);
}

/** Defines `$AS_NODE`, the privilege-drop prefix {@link asSandboxUser} expands to.
 *
 *  The helpers need root only to REPAIR a volume left root-owned by an older task, and they
 *  used to do the whole job as root and chown back at the end — which leaves every file they
 *  touch root-owned for as long as the payload runs. That is seconds for `rtk init` or a
 *  string of `mcp add` calls, and a sibling agent booting in that window reads a config file
 *  it cannot open. Repair first, drop privileges for the payload, keep the trailing chown as
 *  a safety net.
 *
 *  Empty when `runuser` is absent, which restores the previous all-as-root behaviour exactly.
 *  It ships with util-linux and is present in the sandbox image and everything composed from
 *  it, but the merge helper runs in the TASK's image, which an operator can pin to anything —
 *  and a merge that fails there costs the run its MCP servers. */
const SANDBOX_USER_PREFIX_INIT = `if command -v runuser >/dev/null 2>&1; then AS_NODE="runuser -u ${SANDBOX_USER} --"; else AS_NODE=""; fi`;

/** Run one command of a root helper's payload as the sandbox user. Unquoted on purpose:
 *  `$AS_NODE` must word-split into argv, and is empty when the fallback above applies. */
function asSandboxUser(command: string): string {
  return `$AS_NODE ${command}`;
}

/** Repair pass for a volume an older task may have left root-owned; harmless otherwise. */
function repairOwnership(path: string): string {
  return `chown -R ${SANDBOX_UID}:${SANDBOX_GID} ${shellQuote(path)} 2>/dev/null || true`;
}

function contentKey(...parts: string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

/** Distinct exit code from the rtk seed helper script when the sandbox image
 *  has no rtk binary on PATH. Exported so tests can assert on the boundary. */
export const RTK_HELPER_MISSING_BINARY_EXIT = 2;

/** Distinct exit code for `rtk init` itself failing. The helper used to swallow it
 *  (`rtk init … || echo "rtk init exit=$?" >&2`) and then exit on the trailing chown, so a
 *  seed that did nothing was logged as "rtk seeded in task auth volume" — which is how a
 *  flag combination rtk rejects outright survived unnoticed. Exported for the test. */
export const RTK_HELPER_INIT_FAILED_EXIT = 3;

export function ensureTaskAuthVolumes(
  ctx: ProviderAuthCtx,
  taskId: string,
  runner: DockerRunner = defaultDockerRunner,
  db?: Database,
  invocationId?: string,
): Promise<void> {
  const grok = ctx.providerName === 'grok';
  const scope = cliAuthScope({ ...ctx, name: ctx.providerName, id: ctx.providerId });
  const taskKey = `${taskId}:${ctx.providerName}`;
  // Rows that connect elsewhere are checked apart: they may not use each other's copy.
  const key = `${taskKey}:${scope}:${ctx.destinations?.join(' ') ?? ''}`;
  let group = authAdmissionGroups.get(key);
  if (!group || !ensureVolumeRuns.has(key)) {
    group = { taskKey, active: true, ids: new Set() };
    authAdmissionGroups.set(key, group);
  }
  const cohort = group;
  if (invocationId) cohort.ids.add(invocationId);
  return coalesceAuthPreparation(ensureVolumeRuns, key, () =>
    withScopeLock(
      `${taskKey}:ensure`,
      async () => {
        try {
          // Heal a missing helper image before any readiness/credential read, outside
          // the auth lock: building the image can take minutes.
          await ensureSandboxCoreImage(HELPER_IMAGE, runner);
          if (!grok) {
            await ensureTaskAuthVolumesUnlocked(ctx, taskId, runner, false, db, invocationId);
            holdCopy(cohort.ids, taskKey, ctx.destinations);
            return;
          }
          if (!db)
            throw new Error('Grok auth preparation requires the authentication lock database');
          // No task/step/run row or transaction may be held while waiting for this lock.
          const release = await lockSourceLogin(db, scope);
          try {
            const current = await db.query.cliProviders.findFirst({
              where: eq(schema.cliProviders.id, ctx.providerId),
            });
            if (!current || current.userId !== ctx.userId || cliAuthScope(current) !== scope)
              throw new GrokCopyRecoveryError(ctx);
            const userVol = userVolumeForCtx(ctx, 0);
            if (ctx.authMode === 'subscription') {
              const raw = await readAuthFile(userVol, 'auth.json', runner);
              const credential = raw ? parseGrokAuthFile(raw) : null;
              if (!raw) throw new GrokCopyRecoveryError(ctx);
              if (!credential) {
                await admitUnreadableGrokCredential(
                  ctx,
                  taskId,
                  userVol,
                  cliAuthTaskVolumeName(taskId, ctx.providerName, 0),
                  runner,
                );
              } else {
                const fence = await readAuthFile(userVol, GROK_REFRESH_FENCE_FILE, runner);
                if (
                  fence &&
                  fence !== 'none' &&
                  (!/^[a-f0-9]{64}$/.test(fence) ||
                    fence === grokRefreshFingerprint(credential.refreshToken))
                )
                  throw new GrokCopyRecoveryError(ctx);
              }
            }
            await release.assertHeld();
            await ensureTaskAuthVolumesUnlocked(
              {
                ...ctx,
                ...(ctx.authMode === 'subscription' ? await latestGrokVolumeLogin(db, ctx) : {}),
              },
              taskId,
              runner,
              true,
              db,
            );
            await release.assertHeld();
            holdCopy(cohort.ids, taskKey, ctx.destinations);
          } catch (error) {
            if (error instanceof CliLoginRequiredError) {
              try {
                await release.assertHeld();
                await db
                  .update(schema.cliProviders)
                  .set({
                    authStatus: 'unknown',
                    authMessage: error.message,
                    authLastCheckedAt: new Date(),
                  })
                  .where(eq(schema.cliProviders.id, ctx.providerId));
              } catch {
                throw new CliAuthRetryableError('cli_auth_probe_unknown');
              }
            }
            if (
              error instanceof VolumeFileLimitError ||
              error instanceof CliLoginRequiredError ||
              error instanceof CliAuthRetryableError
            )
              throw error;
            log.warn(
              { err: serializeError(error), taskId },
              'Grok admission could not verify auth; retrying',
            );
            throw new CliAuthRetryableError('cli_auth_probe_unknown');
          } finally {
            await release().catch(() => {
              throw new CliAuthRetryableError('cli_auth_probe_unknown');
            });
          }
        } catch (error) {
          if (!(error instanceof VolumeFileLimitError)) throw error;
          warnAuthCopyOnce(
            cliAuthTaskVolumeName(
              taskId,
              ctx.providerName,
              CLI_CREDENTIAL_FILES[ctx.providerName]!.authPathIdx,
            ),
            'credential_size_limit',
            { taskId, provider: ctx.providerName, volume: error.volume },
            'Task preparation refused an oversized credential',
          );
          throw new CliAuthRetryableError('cli_auth_probe_unknown');
        } finally {
          cohort.active = false;
        }
      },
      !!invocationId && ctx.providerName === 'codex',
    ),
  ).finally(() => {
    if (authAdmissionGroups.get(key) === cohort && !ensureVolumeRuns.has(key))
      authAdmissionGroups.delete(key);
  });
}

/** The lock a login or sign-out holds while it rewrites the volumes of `scope`. */
async function lockSourceLogin(db: Database, scope: string, codex = false): Promise<CliAuthLock> {
  const release = await waitForCliAuthLock(db, scope, codex ? CODEX_LOGIN_WAIT_MS : 30_000).catch(
    () => {
      throw new CliAuthRetryableError('cli_auth_probe_unknown');
    },
  );
  if (!release && codex) throw new CodexLoginBusyError();
  if (!release) throw new CliAuthRetryableError('cli_auth_busy');
  return release;
}

function holdCopy(
  ids: Iterable<string>,
  taskKey: string,
  destinations: readonly string[] | undefined,
): void {
  if (destinations === undefined) return;
  for (const id of ids) copyHolders.set(id, { taskKey, destinations });
}

/** A run handed this copy may not have mounted it yet, and every row of a CLI shares its name. A
 *  row connecting elsewhere waits for that run to end rather than give it another login, or take
 *  its own away. */
async function assertNoRunElsewhereHoldsCopy(
  db: Database,
  taskKey: string,
  destinations: readonly string[],
): Promise<void> {
  const others = [...copyHolders].flatMap(([id, held]) =>
    held.taskKey === taskKey &&
    !(
      coversDestinations(held.destinations, destinations) &&
      coversDestinations(destinations, held.destinations)
    )
      ? [id]
      : [],
  );
  if (others.length === 0) return;
  const live = await db.query.cliInvocations.findFirst({
    where: and(
      inArray(schema.cliInvocations.id, others),
      isNotNull(schema.cliInvocations.startedAt),
      isNull(schema.cliInvocations.endedAt),
      isNull(schema.cliInvocations.supersededAt),
    ),
    columns: { id: true },
  });
  if (live) throw new CliAuthRetryableError('cli_auth_busy');
  for (const id of others) copyHolders.delete(id);
}

/** Only the volume-login audit is authority for superseding a copy. A settings
 * secret, usage reconnect or boot migration can advance auth_generation too. */
async function latestGrokVolumeLogin(
  db: Database,
  ctx: ProviderAuthCtx,
): Promise<Pick<ProviderAuthCtx, 'volumeLoginId' | 'volumeLoginAt'>> {
  const members = await db.query.cliProviders.findMany({
    where: cliAuthSetWhere({ ...ctx, id: ctx.providerId, name: ctx.providerName }),
    columns: { id: true },
  });
  const logins = await db
    .select({
      id: schema.auditEvents.id,
      createdAt: schema.auditEvents.createdAt,
      metadata: schema.auditEvents.metadata,
    })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.action, 'cli_provider.login'),
        eq(schema.auditEvents.targetType, 'cli_provider'),
        eq(schema.auditEvents.actorUserId, ctx.userId),
        inArray(
          schema.auditEvents.targetId,
          members.map((row) => row.id),
        ),
        sql`${schema.auditEvents.metadata}->>'source' = 'volume'`,
      ),
    )
    .orderBy(desc(schema.auditEvents.createdAt), desc(schema.auditEvents.id))
    .limit(1);
  const latest = logins[0];
  return latest ? { volumeLoginId: latest.id, volumeLoginAt: latest.createdAt } : {};
}

/** Old copies have no login baseline. A completed volume-login audit after task
 * creation supplies the upgrade bridge. New copies use their Docker-owned id. */
async function hasNewGrokLogin(
  db: Database,
  ctx: ProviderAuthCtx,
  taskId: string,
  label: string | null | undefined,
): Promise<boolean> {
  if (!ctx.volumeLoginId) return false;
  try {
    const fields = JSON.parse(label ?? 'null');
    if (typeof fields?.volumeLoginId === 'string')
      return fields.volumeLoginId !== ctx.volumeLoginId;
  } catch {
    /* Legacy/unknown labels use the audited transition below. */
  }
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { createdAt: true, userId: true },
  });
  return Boolean(
    task && task.userId === ctx.userId && ctx.volumeLoginAt && ctx.volumeLoginAt >= task.createdAt,
  );
}

/** The run ledger covers already-admitted writers even before docker create.
 * Physical containers also cover a superseded/ended run still being stopped.
 * Never archive a moving credential, or let repeated busy retries create archives. */
async function assertGrokCopyQuiescent(
  db: Database,
  ctx: ProviderAuthCtx,
  taskId: string,
  taskVol: string,
  runner: DockerRunner,
): Promise<void> {
  const preparing = [...authAdmissionGroups.values()]
    .filter((group) => group.active && group.taskKey === `${taskId}:${ctx.providerName}`)
    .flatMap((group) => [...group.ids]);
  const providers = await db.query.cliProviders.findMany({
    where: and(eq(schema.cliProviders.userId, ctx.userId), eq(schema.cliProviders.name, 'grok')),
    columns: { id: true },
  });
  const live = await db.query.cliInvocations.findFirst({
    where: and(
      eq(schema.cliInvocations.taskId, taskId),
      isNotNull(schema.cliInvocations.startedAt),
      isNull(schema.cliInvocations.endedAt),
      preparing.length ? notInArray(schema.cliInvocations.id, preparing) : undefined,
      or(
        isNull(schema.cliInvocations.cliProviderId),
        inArray(
          schema.cliInvocations.cliProviderId,
          providers.map((row) => row.id),
        ),
      ),
    ),
    columns: { id: true },
  });
  if (live) throw new CliAuthRetryableError('cli_auth_busy');
  const cleanup = await runner.removeStoppedContainersUsingVolume?.(taskVol);
  if (cleanup && !cleanup.ok) throw new CliAuthRetryableError('cli_auth_probe_unknown');
  if (!runner.volumeHasContainers) throw new CliAuthRetryableError('cli_auth_probe_unknown');
  if (await runner.volumeHasContainers(taskVol)) throw new CliAuthRetryableError('cli_auth_busy');
}

/** Only a confirmed structural refusal after writers drain permits skipping the archive. */
async function grokCopyRefused(
  taskVol: string,
  relPath: string,
  runner: DockerRunner,
): Promise<boolean> {
  const result = await runner.run({
    image: HELPER_IMAGE,
    entrypoint: '',
    user: 'root',
    cmd: ['sh', '-c', checkGrokTaskFile('/x/' + relPath)],
    mounts: [{ source: taskVol, target: '/x', readOnly: true }],
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (!result.timedOut) {
    if (result.exitCode === 0) return false;
    if (result.exitCode === TASK_AUTH_TOO_LARGE || result.exitCode === VOLUME_FILE_NON_REGULAR_EXIT)
      return true;
  }
  throw new CliAuthRetryableError('cli_auth_probe_unknown');
}

/** One recovery copy per login scope. Writers drained before this call; delete
 * the previous archive before copying, retaining the original on every failure. */
async function retireGrokCopy(
  ctx: ProviderAuthCtx,
  taskVol: string,
  idx: number,
  label: string | null | undefined,
  runner: DockerRunner,
  reason = 'superseded_login_or_scope',
): Promise<void> {
  const prefix = `${userVolumeForCtx(ctx, idx)}_retired_`;
  if (!runner.volumeList) throw new CliAuthRetryableError('cli_auth_probe_unknown');
  for (const old of await runner.volumeList(prefix)) {
    if (!old.startsWith(prefix)) continue;
    if (!(await runner.volumeRemove(old)).ok)
      throw new CliAuthRetryableError('cli_auth_probe_unknown');
  }
  // A fixed name also bounds leftovers if a helper or worker dies during copying.
  const retired = `${prefix}copy`;
  try {
    const created = await runner.volumeCreate(retired, {
      'haive.auth-retired': JSON.stringify({
        taskVol,
        source: label ?? null,
        reason,
      }),
    });
    if (!created.ok) throw new CliAuthRetryableError('cli_auth_probe_unknown');
    const kept = await runner.run({
      image: HELPER_IMAGE,
      entrypoint: '',
      user: 'root',
      cmd: ['sh', '-c', 'cp -a /src/. /dst/ && diff -qr /src /dst'],
      mounts: [
        { source: taskVol, target: '/src', readOnly: true },
        { source: retired, target: '/dst', readOnly: false },
      ],
      timeoutMs: HELPER_TIMEOUT_MS,
    });
    if (kept.exitCode !== 0 || kept.timedOut)
      throw new CliAuthRetryableError('cli_auth_probe_unknown');
  } catch (error) {
    // If Docker refuses cleanup, the next attempt removes this exact same name.
    await runner.volumeRemove(retired).catch(() => {});
    throw error;
  }
  log.info({ taskVol, retired, userId: ctx.userId }, 'preserved superseded Grok task auth copy');
}

async function ensureTaskAuthVolumesUnlocked(
  ctx: ProviderAuthCtx,
  taskId: string,
  runner: DockerRunner,
  preserveGrokCopy = false,
  db?: Database,
  invocationId?: string,
): Promise<void> {
  const meta = getCliProviderMetadata(ctx.providerName);
  for (let idx = 0; idx < meta.authConfigPaths.length; idx += 1) {
    const userVol = userVolumeForCtx(ctx, idx);
    const taskVol = cliAuthTaskVolumeName(taskId, ctx.providerName, idx);
    // Resolved BEFORE the probe, because a source that no longer exists must not be compared
    // against: it would fingerprint as empty, read as "moved on", and the recreate below would
    // then populate an EMPTY volume — destroying the only credentials the task still had.
    const readSource = async () => {
      const exists = await runner.volumeExists(userVol, { throwOnFailure: preserveGrokCopy });
      // An api_key row is not handed a login made for elsewhere: its copy starts empty.
      const withheld =
        exists &&
        ctx.destinations !== undefined &&
        (await withholdsLogin(
          { name: ctx.providerName, authMode: ctx.authMode },
          ctx.destinations,
          userVol,
          idx,
          runner,
        ));
      return { withheld, userHasData: exists && !withheld };
    };
    const source = await readSource();
    let { userHasData } = source;
    // Such a copy never held the volume's login, so what its runs write in it is not one to keep.
    const grokLineage = preserveGrokCopy && !source.withheld;
    const credRelPath = credentialRelPath(ctx.providerName, idx);

    if (await runner.volumeExists(taskVol, { throwOnFailure: preserveGrokCopy })) {
      const label = preserveGrokCopy
        ? await runner.volumeLabel?.(taskVol, AUTH_SOURCE_LABEL)
        : undefined;
      const refusal =
        grokLineage && authSourceLabelRefusal(label ?? undefined, authSourceIdentity(ctx, idx));
      // A settings change explicitly chooses another scope. Keep the old copy before
      // adopting it; neither a refresh nor a changed source fingerprint is a new login.
      let scopeChanged = false;
      if (refusal && label && label !== NO_SOURCE_SENTINEL) {
        try {
          const fields = JSON.parse(label);
          scopeChanged =
            (fields.version === undefined || fields.version === 1) &&
            typeof fields.userVolume === 'string' &&
            (fields.userVolume !== userVol ||
              fields.authMode !== ctx.authMode ||
              fields.isolateAuth !== ctx.isolateAuth);
        } catch {
          /* An unknown contract needs a subsequent login. */
        }
      }
      const newerLogin = grokLineage && (await hasNewGrokLogin(db!, ctx, taskId, label));
      // A copy whose login was made for other addresses is never handed to this row.
      const elsewhere =
        ctx.destinations !== undefined &&
        needsLabelCheck(ctx.providerName, ctx.destinations) &&
        !coversDestinations(
          labelledDestinations(
            ctx.providerName,
            await runner.volumeLabel?.(taskVol, LOGIN_DESTINATIONS_LABEL),
          ),
          ctx.destinations,
        );
      const superseded = preserveGrokCopy && (scopeChanged || newerLogin || elsewhere);
      let refusedCopy = false;
      if (!superseded && refusal) {
        if (label !== NO_SOURCE_SENTINEL) throw new GrokCopyRecoveryError(ctx);
        refusedCopy = await grokCopyRefused(taskVol, credRelPath!, runner);
        if (!refusedCopy && (await readAuthFile(taskVol, credRelPath!, runner)))
          throw new GrokCopyRecoveryError(ctx);
      }
      // A gemini copy made before agents got private copies may hold planted hooks, so it is
      // rebuilt. Only a login the rebuild could not put back keeps it: the login volume may be
      // gone, or recreated empty after a sign-out. A copy made from no login volume never held one.
      // Gemini only: a claude or antigravity volume keeps what it holds, since an unlabelled one
      // may carry the plugins 01b installed into a running task.
      let writableByAgents = false;
      if (
        ctx.providerName === 'gemini' &&
        runner.volumeLabel &&
        (await runner.volumeLabel(taskVol, AUTH_HOME_LABEL)) !== AUTH_HOME_PRIVATE_COPY
      ) {
        writableByAgents =
          !credRelPath ||
          (await runner.volumeLabel(taskVol, AUTH_SOURCE_LABEL)) === NO_SOURCE_SENTINEL ||
          !(await holdsIrreplaceableLogin(
            taskVol,
            userHasData ? userVol : null,
            credRelPath,
            runner,
          ));
      }
      let readiness: VolumeReadiness | 'refused_copy';
      if (superseded || elsewhere) readiness = 'source_moved';
      else if (refusedCopy) readiness = 'refused_copy';
      else if (writableByAgents) readiness = 'not_ready';
      else {
        try {
          readiness = await isTaskVolumeReady(
            taskVol,
            runner,
            userHasData ? userVol : null,
            credRelPath,
            grokLineage,
          );
        } catch (error) {
          if (!(
            error instanceof VolumeFileLimitError || error instanceof NonRegularVolumeFileError
          ))
            throw error;
          if (!grokLineage || error.volume !== taskVol) throw error;
          readiness = 'refused_copy';
        }
      }
      if (superseded || readiness === 'refused_copy') {
        // A subscription must have a credential to replace the old one. API-key
        // mode deliberately starts with an empty auth volume, using injected env.
        if (ctx.authMode === 'subscription') {
          const raw = await readAuthFile(userVol, credRelPath!, runner);
          if (!raw) throw new GrokCopyRecoveryError(ctx);
          if (!parseGrokAuthFile(raw))
            await admitUnreadableGrokCredential(ctx, taskId, userVol, taskVol, runner);
        }
        await assertGrokCopyQuiescent(db!, ctx, taskId, taskVol, runner);
        // Check before touching the previous archive. A writer could have repaired or
        // rotated the credential since the readiness probe, in which case probe again.
        if (await grokCopyRefused(taskVol, credRelPath!, runner)) readiness = 'refused_copy';
        else if (superseded) await retireGrokCopy(ctx, taskVol, idx, label, runner);
        else throw new CliAuthRetryableError('cli_auth_busy');
      }
      if (readiness === 'recovery_required') throw new GrokCopyRecoveryError(ctx);
      if (
        readiness === 'source_moved' &&
        preserveGrokCopy &&
        !superseded &&
        ctx.authMode === 'subscription'
      ) {
        // A readable credential is never replaced by an unreadable one without keeping it first.
        const source = await readAuthFile(userVol, credRelPath!, runner);
        if (source && !parseGrokAuthFile(source)) {
          const copy = await readAuthFile(taskVol, credRelPath!, runner);
          if (copy && parseGrokAuthFile(copy)) {
            await assertGrokCopyQuiescent(db!, ctx, taskId, taskVol, runner);
            await retireGrokCopy(ctx, taskVol, idx, label, runner, 'unreadable_source_replaced');
          }
        }
      }
      if (readiness === 'ready') {
        if (ctx.providerName === 'codex')
          await ensureCodexCredentials(
            taskVol,
            runner,
            invocationId ? { taskId, invocationId } : undefined,
          );
        continue;
      }
      if (readiness === 'refused_copy') {
        log.warn(
          { volume: taskVol, provider: ctx.providerName },
          'Rebuilding refused Grok task copy without archiving it',
        );
      } else if (readiness === 'source_moved') {
        // Not a fault: the user re-authenticated after this task started. Recreated through
        // exactly the same path a half-built volume takes, so there is one repair, not two.
        log.info({ taskVol, userVol }, 'task auth credentials were refreshed, recopying');
      } else {
        log.warn({ taskVol }, 'task auth volume exists but not ready, recreating');
      }
      if (ctx.destinations !== undefined && db) {
        await assertNoRunElsewhereHoldsCopy(db, `${taskId}:${ctx.providerName}`, ctx.destinations);
      }
      // It may hold the only copy of a token its CLI rotated for another row.
      // Grok already handled recovery above.
      if (elsewhere && !preserveGrokCopy && db) {
        await returnCopiesToSource(db, taskId, ctx.providerName, runner);
      }
      let removed = await runner.volumeRemove(taskVol);
      if (!removed.ok && (preserveGrokCopy || elsewhere)) {
        throw new CliAuthRetryableError('cli_auth_busy');
      }
      if (!removed.ok && /in use/i.test(removed.stderr)) {
        // In use → a CONCURRENT sibling agent (08c fans out 2 agents that share this
        // per-task volume) is mid-setup with the volume mounted by its populate helper,
        // which is what produced the EXIT -1. Wait for it to make the volume ready and
        // reuse it; only if it stays unready do we retry the remove (the sibling's
        // helper has exited by then) and recreate.
        // Keep demanding freshness when that is what sent us here: a stale volume already has
        // its ready marker, so a readiness-only wait would succeed immediately and hand this
        // invocation the very credentials the user just replaced.
        if (
          await waitForTaskVolumeReady(
            taskVol,
            runner,
            readiness === 'source_moved' && userHasData ? userVol : null,
            credRelPath,
            preserveGrokCopy,
          )
        ) {
          if (ctx.providerName === 'codex')
            await ensureCodexCredentials(
              taskVol,
              runner,
              invocationId ? { taskId, invocationId } : undefined,
            );
          continue;
        }
        removed = await removeVolumeWithRetry(taskVol, runner);
      }
      if (!removed.ok) {
        // A volume Docker will not let go of is held by a RUNNING sibling, and a CLI turn can
        // hold it for the length of its timeout — far past any wait worth doing inside a job
        // that is occupying a queue slot. What to do about it depends on WHICH verdict sent
        // us here, and the two are not close.
        //
        // `source_moved` degrades: carry on with the copy we have. A moved source is not
        // proof this task's credentials are dead — it is most often ANOTHER task ending,
        // because `syncRefreshedAuthToUserVolumes` writes a rotated token back to the user
        // volume at teardown and codex rotates its OAuth token single-use. That fires far
        // more often than a re-login, and this task's own copy is the token this task has
        // been using. Failing the invocation would deny the task work AND not refresh
        // anything; the next dispatch after the sibling exits replaces the volume properly.
        if (readiness === 'source_moved') {
          if (preserveGrokCopy) throw new CliAuthRetryableError('cli_auth_busy');
          log.warn(
            {
              taskVol,
              userVol,
              exitCode: removed.exitCode ?? null,
              reason: 'stale_auth_volume_remove_failed',
            },
            'auth source moved but the volume is held by a running invocation; ' +
              'continuing on the existing copy and refreshing at the next dispatch',
          );
          if (ctx.providerName === 'codex')
            await ensureCodexCredentials(
              taskVol,
              runner,
              invocationId ? { taskId, invocationId } : undefined,
            );
          continue;
        }
        // `not_ready` is a half-built volume: unusable, so there is nothing to degrade to.
        throw new Error(
          `Failed to remove stale task auth volume ${taskVol}: ${removed.stderr || 'unknown error'}`,
        );
      }
    }

    // A login through a sibling row can replace the source, so its lock is held from the read the
    // copy is made from until the copy is made. Grok's caller holds it already.
    const release =
      ctx.destinations !== undefined && db && !preserveGrokCopy
        ? await lockSourceLogin(
            db,
            cliAuthScope({ ...ctx, name: ctx.providerName, id: ctx.providerId }),
            ctx.providerName === 'codex',
          )
        : undefined;
    try {
      if (release) {
        if (
          ctx.providerName === 'codex' &&
          ctx.authMode === 'subscription' &&
          db &&
          !(await codexTerminalScopeAllows(
            db,
            cliAuthScope({ ...ctx, name: ctx.providerName, id: ctx.providerId }),
          ))
        )
          throw new CodexLoginBusyError();
        ({ userHasData } = await readSource());
      }
      await makeTaskCopy(ctx, taskId, runner, idx, userHasData, invocationId);
    } finally {
      await release?.();
    }
  }
}

/** Creates a task's copy of the login volume at `idx` and fills it from the source. */
async function makeTaskCopy(
  ctx: ProviderAuthCtx,
  taskId: string,
  runner: DockerRunner,
  idx: number,
  userHasData: boolean,
  invocationId?: string,
): Promise<void> {
  const userVol = userVolumeForCtx(ctx, idx);
  const taskVol = cliAuthTaskVolumeName(taskId, ctx.providerName, idx);
  const credRelPath = credentialRelPath(ctx.providerName, idx);
  // A copy of the source reaches as far as the source does, so a token the CLI rotates can go back.
  const source =
    ctx.destinations !== undefined && userHasData
      ? labelledDestinations(
          ctx.providerName,
          await runner.volumeLabel?.(userVol, LOGIN_DESTINATIONS_LABEL),
        )
      : undefined;
  // What the copy holds a login for. An api_key row the source does not cover copied no login from
  // it (withholdsLogin), and an empty copy is for what the row itself may receive.
  const madeFor =
    ctx.destinations === undefined
      ? undefined
      : source && (ctx.authMode === 'subscription' || coversDestinations(source, ctx.destinations))
        ? source
        : loginDestinations(ctx.providerName, ctx.destinations);
  // A login made since admission may be for elsewhere; the retry refuses it in words.
  if (madeFor && !coversDestinations(madeFor, ctx.destinations!)) {
    throw new CliAuthRetryableError('cli_auth_busy');
  }

  const created = await runner.volumeCreate(taskVol, {
    ...(madeFor ? { [LOGIN_DESTINATIONS_LABEL]: JSON.stringify(madeFor) } : {}),
    [AUTH_SOURCE_LABEL]: userHasData ? authSourceIdentity(ctx, idx) : NO_SOURCE_SENTINEL,
    ...(usesPrivateAuthCopy(ctx.providerName) ? { [AUTH_HOME_LABEL]: AUTH_HOME_PRIVATE_COPY } : {}),
  });
  if (!created.ok) {
    throw new Error(
      `Failed to create task auth volume ${taskVol}: ${created.stderr || 'unknown error'}`,
    );
  }
  warnedAuthCopies.delete(taskVol);
  // The volume this task's rtk seed and MCP config were written into is gone. Their applied
  // identities are in-process and would otherwise make every writer skip, leaving the fresh
  // volume without the tooling the next agent expects — for codex that is the whole
  // `config.toml` MCP surface. Always reached on a recreate, whether it was a half-built
  // volume or refreshed credentials.
  clearTaskAuthPreparationState(taskId, ctx.providerName);

  const mounts: DockerVolumeMount[] = [{ source: taskVol, target: '/dst', readOnly: false }];
  if (userHasData) {
    mounts.push({ source: userVol, target: '/src', readOnly: true });
  }

  // Docker creates the named-volume mountpoint owned by root. The CLI sandbox
  // runs as node (uid 1000), so we must chown the volume root (and any copied
  // contents) to 1000:1000 before the CLI can write into the mount.
  // The fingerprint is recorded LAST and from the source, so a copy that died half way
  // leaves no record and the next probe reads the volume as not ready rather than as fresh.
  // One rule, decided INSIDE the helper where the mount actually happens: an EMPTY source is
  // no source. Both ways of arriving there want the same thing, and neither wants a failure.
  //
  // A declared auth path can be legitimately empty — gemini declares `~/.config/gemini` and
  // `~/.gemini`, keeps its credential in the second, and the login flow creates volumes for
  // both — so refusing on an empty mount would leave that volume unready on every retry and
  // break the provider outright. And a volume that VANISHED mid-run (handleSignOutJob runs
  // in the same worker, and a `-v` mount recreates a missing name) lands in exactly the same
  // state. Recording the sentinel is what makes both self-healing: it can never equal a
  // fingerprint, so the copy is redone the moment a credential is there to copy.
  const emptyCopy =
    `chown 1000:1000 /dst; printf '%s' ${NO_SOURCE_SENTINEL} > /dst/${SOURCE_MARKER}; ` +
    `touch /dst/${READY_MARKER}`;
  const copyScript = userHasData
    ? `if [ -z "$(ls -A /src 2>/dev/null)" ]; then ${emptyCopy}; else ` +
      // Fingerprint BEFORE the copy. Hashing afterwards records what the source is NOW
      // against bytes that may already be older — a concurrent harvest or re-login landing
      // between the two would make every later probe see marker == source and accept the
      // stale copy forever. Taken first, the same race records a fingerprint that no longer
      // matches, so the next probe retries: one wasted recopy instead of a permanent miss.
      (credRelPath && ctx.providerName === 'grok'
        ? checkGrokFileType('/src/' + credRelPath) + '; '
        : '') +
      (credRelPath && (ctx.providerName === 'gemini' || ctx.providerName === 'grok')
        ? checkAuthSize('/src/' + credRelPath) + '; '
        : '') +
      `fp=$(${sourceFingerprintSh('/src', credRelPath)}); ` +
      `cp -a /src/. /dst/ 2>/dev/null || true; ` +
      // Admission records belong only to the permanent login.
      (ctx.providerName === 'codex'
        ? 'rm -f -- /dst/.haive-codex-run-* /dst/.auth-mirror.lock; '
        : '') +
      `printf '%s' "$fp" > /dst/${SOURCE_MARKER}; ` +
      `chown -R 1000:1000 /dst; touch /dst/${READY_MARKER}; fi`
    : emptyCopy;

  const result = await runner.run({
    image: HELPER_IMAGE,
    cmd: ['bash', '-c', copyScript],
    labels:
      ctx.providerName === 'codex' && invocationId
        ? codexHelperLabels({ taskId, invocationId })
        : undefined,
    mounts,
    entrypoint: '',
    user: 'root',
    timeoutMs: HELPER_TIMEOUT_MS,
  });

  if (!result.timedOut && result.exitCode === AUTH_TOO_LARGE && credRelPath)
    throw new VolumeFileLimitError(userVol);
  if (
    !result.timedOut &&
    result.exitCode === VOLUME_FILE_NON_REGULAR_EXIT &&
    credRelPath &&
    ctx.providerName === 'grok'
  )
    throw new NonRegularVolumeFileError(userVol, credRelPath);
  if (result.exitCode !== 0 || result.timedOut) {
    log.warn(
      { taskVol, userVol, exitCode: result.exitCode, reason: 'auth_volume_copy_failed' },
      'task auth volume copy helper exited non-zero',
    );
    throw new Error(
      `Task auth volume copy failed for ${taskVol} (exit ${result.exitCode ?? 'unknown'})`,
    );
  }

  if (ctx.providerName === 'codex')
    await ensureCodexCredentials(
      taskVol,
      runner,
      invocationId ? { taskId, invocationId } : undefined,
    );
  log.info({ taskVol, userVol, userHasData }, 'task auth volume ready');
}

/** True when a gemini task volume holds a login its login volume cannot replace. Only a clean
 *  "no" allows the rebuild: a probe that could not run keeps the copy for a later dispatch. */
async function holdsIrreplaceableLogin(
  taskVol: string,
  userVol: string | null,
  credRelPath: string,
  runner: DockerRunner,
): Promise<boolean> {
  // The second file is gemini-cli's store under GEMINI_FORCE_ENCRYPTED_FILE_STORAGE.
  const holds = (dir: string) =>
    `{ [ -f '${dir}/${credRelPath}' ] || [ -f '${dir}/gemini-credentials.json' ]; }`;
  const mounts: DockerVolumeMount[] = [{ source: taskVol, target: '/x', readOnly: true }];
  if (userVol) mounts.push({ source: userVol, target: '/src', readOnly: true });
  const result = await runner.run({
    image: HELPER_IMAGE,
    cmd: ['sh', '-c', `if ${holds('/x')} && ! ${holds('/src')}; then exit 10; fi`],
    mounts,
    entrypoint: '',
    user: 'root',
    timeoutMs: 15_000,
  });
  return result.exitCode !== 0;
}

/** Poll until the volume is ready or the wait elapses. A concurrent sibling agent
 *  (08c fan-out shares this per-task volume) may be mid-setup; wait for it rather than
 *  racing a remove against its mounted populate helper. */
async function waitForTaskVolumeReady(
  taskVol: string,
  runner: DockerRunner,
  /** The source to keep demanding, or null to wait on readiness alone.
   *
   *  Which one is right depends on WHY the remove was attempted, and getting it wrong is how
   *  a refreshed credential gets thrown away. Waiting on readiness is correct for a half-built
   *  volume: a sibling is mid-populate from the same source, so its finished volume is exactly
   *  what this caller wanted. It is WRONG for a stale one — that volume already carries a
   *  `.haive-ready` marker, so the wait returns true on its first poll and the caller reuses
   *  the expired credentials the refresh was supposed to replace. Passing the source keeps the
   *  freshness requirement, and still lets a sibling that recreates the volume satisfy it. */
  userVol: string | null,
  credRelPath: string | null,
  preserveGrokCopy = false,
): Promise<boolean> {
  const deadline = Date.now() + VOLUME_READY_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, VOLUME_READY_POLL_MS));
    const readiness = await isTaskVolumeReady(
      taskVol,
      runner,
      userVol,
      credRelPath,
      preserveGrokCopy,
    );
    if (readiness === 'recovery_required')
      throw new CliAuthRetryableError('cli_auth_probe_unknown');
    if (readiness === 'ready') return true;
  }
  return false;
}

/** Remove a volume, retrying on a transient "volume is in use" (a sibling's populate
 *  helper exiting). Returns the last attempt's result. */
async function removeVolumeWithRetry(
  taskVol: string,
  runner: DockerRunner,
): Promise<DockerVolumeOpResult> {
  let last = await runner.volumeRemove(taskVol);
  for (
    let attempt = 0;
    !last.ok && /in use/i.test(last.stderr) && attempt < VOLUME_REMOVE_RETRIES;
    attempt += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, VOLUME_READY_POLL_MS));
    last = await runner.volumeRemove(taskVol);
  }
  return last;
}

async function isTaskVolumeReady(
  taskVol: string,
  runner: DockerRunner,
  /** The volume this copy was taken from, when it still exists. Passing it turns the probe
   *  into a freshness check as well; passing null keeps the old readiness-only behaviour.
   *
   *  NULL when the user volume is GONE, and that case must not recreate: a missing source
   *  would fingerprint as empty, read as "moved on", and the recreate would then populate an
   *  EMPTY task volume — deleting the only credentials the task still had. */
  userVol: string | null,
  /** Which file to compare, from {@link credentialRelPath}; null hashes the whole directory. */
  credRelPath: string | null,
  preserveGrokCopy = false,
): Promise<VolumeReadiness> {
  // Verify both the readiness marker AND that the volume root is owned by the
  // sandbox user (1000). Early versions of ensureTaskAuthVolumes left the mount
  // root owned by root, which the CLI cannot write to. Treating those as stale
  // forces a recreate on first use.
  //
  // Then, when a source is given, compare the fingerprint recorded at populate time against
  // the source's current one. The per-task volume is otherwise a SNAPSHOT for the life of the
  // task, so a `cli login` performed after the task started reached new tasks only — MEASURED
  // on 2026-09-13, six live tasks each held a different expired amp token while the user
  // volume had a valid one, and every step-summary invocation failed `Session expired and
  // could not be refreshed` with no way back short of deleting a volume by hand.
  const checks = [
    `test -f /x/${READY_MARKER} || exit 1`,
    `[ "$(stat -c %u /x)" = "1000" ] || exit 1`,
  ];
  // A fingerprint is at most 32 hex digits. Both comparisons must use the same
  // read so a changed marker cannot supply two different baselines.
  const baseline = `rec=$(node -e ${markerReaderCommand(32)} /x/${SOURCE_MARKER}) || exit ${AUTH_STAT_FAILED}`;
  if (preserveGrokCopy) {
    // Three-way lineage: only an unchanged snapshot may be discarded when its
    // source moved. Different task bytes may be the only newer login. Missing
    // lineage/readiness cannot justify deleting an existing credential either.
    checks.unshift(
      `copy=$(${sourceFingerprintSh('/x', credRelPath)})`,
      baseline,
      `cur=${userVol ? `$(${sourceFingerprintSh('/src', credRelPath)})` : CREDENTIAL_ABSENT}`,
      `if [ ! -f /x/${READY_MARKER} ] && { [ "$copy" = "$cur" ] || [ "$copy" = "$rec" ] || [ "$copy" = '${CREDENTIAL_ABSENT}' ]; }; then exit 1; fi`,
      `if [ "$copy" != '${CREDENTIAL_ABSENT}' ]; then`,
      `  [ -n "$rec" ] && [ "$rec" != '${NO_SOURCE_SENTINEL}' ] && test -f /x/${READY_MARKER} && [ "$(stat -c %u /x)" = "1000" ] || exit ${VOLUME_RECOVERY_REQUIRED_EXIT}`,
      `  if [ "$cur" != '${CREDENTIAL_ABSENT}' ] && [ "$cur" != "$rec" ] && [ "$copy" != "$rec" ] && [ "$copy" != "$cur" ]; then exit ${VOLUME_RECOVERY_REQUIRED_EXIT}; fi`,
      `elif [ "$cur" != '${CREDENTIAL_ABSENT}' ]; then exit ${VOLUME_SOURCE_MOVED_EXIT}; fi`,
    );
  }
  if (userVol) {
    checks.push(
      // A volume populated with no source carries NO_SOURCE_SENTINEL here, which can never
      // equal a fingerprint — so the comparison below recreates it the moment a source appears,
      // with no branch of its own.
      ...(preserveGrokCopy ? [] : [baseline]),
      // No record: populated before this existed. Read as fresh rather than recreated, so a
      // deploy does not invalidate every task in flight.
      `if [ -n "$rec" ]; then`,
      // An EMPTY source is never evidence that credentials moved on, and the guard has to be
      // HERE rather than in the caller's existence check: mounting a named volume CREATES it
      // when it is missing, so a sign-out landing between that check and this run materialises
      // an empty `/src` that would fingerprint as "moved" — and the recreate would then replace
      // the task's only credential snapshot with nothing. Reading it as unchanged keeps the
      // snapshot, which is the same direction the caller's null-source case already takes.
      `  if [ -n "$(ls -A /src 2>/dev/null)" ]; then`,
      `    cur=$(${sourceFingerprintSh('/src', credRelPath)})`,
      // Only a source that HAS the credential can say the credentials moved on. Present ->
      // absent is not a refresh: grok is documented to give up and DELETE auth.json, and
      // replacing a task's still-usable snapshot with a source that has no credential at all
      // destroys the one copy that still works. Absent -> present is still a refresh, because
      // `rec` is then the sentinel and cannot equal a hash — one condition, both directions.
      `    if [ "$cur" != '${CREDENTIAL_ABSENT}' ]; then`,
      `      [ "$rec" = "$cur" ] || exit ${VOLUME_SOURCE_MOVED_EXIT}`,
      '    fi',
      '  fi',
      'fi',
    );
  }
  // Bound the credential fingerprints before hashing, too.
  const bounded =
    credRelPath && (preserveGrokCopy || credRelPath === CLI_CREDENTIAL_FILES.gemini?.relPath);
  if (bounded) {
    if (preserveGrokCopy) checks.unshift(checkGrokTaskFile('/x/' + credRelPath));
    if (userVol) checks.unshift(checkAuthSize('/src/' + credRelPath));
  }
  const mounts: DockerVolumeMount[] = [{ source: taskVol, target: '/x', readOnly: true }];
  if (userVol) mounts.push({ source: userVol, target: '/src', readOnly: true });
  const result = await runner.run({
    image: HELPER_IMAGE,
    cmd: ['sh', '-c', checks.join('\n')],
    mounts,
    entrypoint: '',
    user: 'root',
    timeoutMs: 15_000,
  });
  warnMarkerRefusal(taskVol, result.stderr, SOURCE_MARKER);
  if (!result.timedOut && result.exitCode === AUTH_STAT_FAILED)
    throw new CliAuthRetryableError('cli_auth_probe_unknown');
  if (bounded && !result.timedOut) {
    if (result.exitCode === AUTH_TOO_LARGE && userVol) throw new VolumeFileLimitError(userVol);
    if (preserveGrokCopy && result.exitCode === VOLUME_FILE_NON_REGULAR_EXIT)
      throw new NonRegularVolumeFileError(taskVol, credRelPath);
    if (result.exitCode === TASK_AUTH_TOO_LARGE) throw new VolumeFileLimitError(taskVol);
  }
  if (preserveGrokCopy && (result.timedOut || ![0, 1, 2, 3].includes(result.exitCode ?? -1)))
    throw new CliAuthRetryableError('cli_auth_probe_unknown');
  if (result.exitCode === 0) return 'ready';
  if (preserveGrokCopy && result.exitCode === VOLUME_RECOVERY_REQUIRED_EXIT)
    return 'recovery_required';
  return result.exitCode === VOLUME_SOURCE_MOVED_EXIT ? 'source_moved' : 'not_ready';
}

/** Puts a task's copies of one CLI back into the volumes they were taken from, before one of them
 *  is replaced. A copy that cannot be put back now stays, and the run is tried again. */
async function returnCopiesToSource(
  db: Database,
  taskId: string,
  providerName: CliProviderName,
  runner: DockerRunner,
): Promise<void> {
  const outcome = { retry: false, busy: false };
  for (const provider of await taskAuthProviders(db, taskId)) {
    if (provider.name !== providerName) continue;
    await syncProviderAuthBack(
      taskId,
      provider,
      db,
      runner,
      providerName === 'codex' ? 0 : undefined,
      outcome,
      true,
    );
  }
  if (providerName === 'codex' && outcome.busy) throw new CodexLoginBusyError();
  // Only a held lock clears by itself; the other code is given up after its allowance of retries.
  if (outcome.retry) {
    throw new CliAuthRetryableError(outcome.busy ? 'cli_auth_busy' : 'cli_auth_probe_unknown');
  }
}

/** True when at least one of the provider's per-path user auth volumes exists.
 *  Branches on `ctx.isolateAuth`: isolated providers check their per-provider
 *  volume namespace, shared providers check the legacy per-user namespace. */
export async function userAuthVolumeExists(
  ctx: ProviderAuthCtx,
  runner: DockerRunner = defaultDockerRunner,
): Promise<boolean> {
  const meta = getCliProviderMetadata(ctx.providerName);
  for (let idx = 0; idx < meta.authConfigPaths.length; idx += 1) {
    const userVol = userVolumeForCtx(ctx, idx);
    if (await runner.volumeExists(userVol)) return true;
  }
  return false;
}

export function resolveTaskAuthMounts(
  providerName: CliProviderName,
  taskId: string,
): DockerVolumeMount[] {
  const meta = getCliProviderMetadata(providerName);
  const mounts: DockerVolumeMount[] = meta.authConfigPaths.map((raw, idx) => ({
    source: cliAuthTaskVolumeName(taskId, providerName, idx),
    target: expandTildeToSandbox(raw),
    readOnly: false,
    kind: 'auth' as const,
    ...(usesPrivateAuthCopy(providerName) || providerName === 'codex'
      ? { privateCopy: true as const }
      : {}),
    ...(providerName === 'codex' ? { codexSharedCredentials: true as const } : {}),
  }));
  if (providerName === 'codex')
    mounts.push({
      source: cliAuthTaskVolumeName(taskId, providerName, 0),
      target: '/haive/codex-cred',
      subpath: '.haive-cred',
      readOnly: false,
      kind: 'auth',
    });
  return mounts;
}

/** Whether `image`'s rtk runs `rtk hook <agent>`, which every hook the seed writes calls. The
 *  seed runs rtk init from HELPER_IMAGE, and a task can run another rtk: an env-template image
 *  installs the repository's pin. MEASURED: 0.37.2 has no `hook codex` and rejects it with exit 2
 *  and a usage error on stderr, which codex takes as a hook blocking the tool call, so a 1.0
 *  seed blocked every shell command of a codex task pinned to 0.x. Asked of the image itself, by
 *  exit code rather than by version, once per image id and agent: a caller names the image by tag
 *  or by id. A run that produced no status (a spawn failure, a timeout) answers null and is asked
 *  again next time. */
const rtkHookSupport = new Map<string, Promise<boolean | null>>();

async function probeRtkHook(
  image: string,
  agent: string,
  runner: DockerRunner,
): Promise<boolean | null> {
  if (image === HELPER_IMAGE) return true;
  const imageId = await runner.inspect(image).then(
    (inspected) => inspected.imageId ?? image,
    () => image,
  );
  const key = `${imageId}|${agent}`;
  const known = rtkHookSupport.get(key);
  if (known) return known;
  const unanswered = (timedOut: boolean): null => {
    rtkHookSupport.delete(key);
    log.warn(
      { image, agent, timedOut },
      'rtk hook probe gave no status: this dispatch runs without the RTK hook',
    );
    return null;
  };
  const probe = runner
    .run({
      image: imageId,
      cmd: ['sh', '-c', `rtk hook ${agent} --help >/dev/null 2>&1`],
      entrypoint: '',
      timeoutMs: HELPER_TIMEOUT_MS,
    })
    .then((result) =>
      result.exitCode === null ? unanswered(result.timedOut) : result.exitCode === 0,
    )
    .catch(() => unanswered(false));
  rtkHookSupport.set(key, probe);
  return probe;
}

/** {@link probeRtkHook} for a caller that only adds the hook: no answer is no hook. */
export async function imageRunsRtkHook(
  image: string,
  agent: string,
  runner: DockerRunner = defaultDockerRunner,
): Promise<boolean> {
  return (await probeRtkHook(image, agent, runner)) === true;
}

// rtk's own status, from the one line the helper script writes for it. The rest of stderr
// stays out of logs: it is whatever rtk printed while reading the CLI's settings.
function rtkExitCode(stderr: string): number | null {
  // The helper's echo is its last stderr write (the chown after it discards its own), so the
  // last match is the helper's even when rtk printed a line of the same shape.
  const code = [...stderr.matchAll(/rtk init exit=(\d{1,3})$/gm)].at(-1)?.[1];
  return code === undefined ? null : Number(code);
}

/**
 * Inject RTK hook configs into the per-task auth volume(s) for `providerName`.
 * Uses the rtk binary baked into the sandbox image; calls
 * `rtk init -g --auto-patch [--gemini|--codex]` so rtk's own merge logic
 * handles idempotency, JSON deep-merge into a pre-existing settings.json
 * (claude-code creates one with theme/onboarding state on first login), and
 * the CLAUDE.md / AGENTS.md `@RTK.md` reference injection.
 *
 * `runtimeImage` is the image the CLI runs in, `null` when it runs the base itself (the
 * runInSandbox fallback), and the volume is prepared for that image: one whose rtk runs the
 * CLI's hook is seeded, and one whose rtk cannot (`imageRunsRtkHook`) has rtk taken back out
 * (`rtk init -g … --uninstall`), since a seed for an earlier image of the task may have
 * written a hook that image's rtk rejects.
 *
 * No-op when the provider has no rtk-supported flag (amp); callers should
 * additionally skip this entirely when `repositories.rtk_enabled=false`.
 *
 * Idempotent on re-run: rtk's `hook_already_present` check elides duplicate
 * insertions. Failures are logged but do not throw — rtk seeding is a
 * best-effort layer over the auth-restore path.
 */

export async function seedRtkInTaskVolume(
  taskId: string,
  providerName: CliProviderName,
  runtimeImage: string | null,
  runner: DockerRunner = defaultDockerRunner,
): Promise<void> {
  // Its identity is the image: the same image is prepared once per task, not once per
  // invocation, and the slot keeps the LAST image applied, so a task whose image changes is
  // prepared again, every time it changes. A repository's rtk pin can move mid-task, and the
  // next invocation then composes another image, whose rtk the hooks must follow.
  const image = runtimeImage ?? HELPER_IMAGE;
  await applyAuthPreparationOnce(rtkSeedRuns, `${taskId}|${providerName}|rtk`, image, () =>
    providerName === 'gemini'
      ? withGeminiSettingsLock(cliAuthTaskVolumeName(taskId, 'gemini', 1), () =>
          // The seed rewrites settings.json, so the policy helper merges Haive's hook again.
          seedRtkInTaskVolumeUnlocked(taskId, providerName, image, runner).finally(() =>
            forgetGeminiSettings(taskId),
          ),
        )
      : seedRtkInTaskVolumeUnlocked(taskId, providerName, image, runner),
  );
}

async function seedRtkInTaskVolumeUnlocked(
  taskId: string,
  providerName: CliProviderName,
  image: string,
  runner: DockerRunner,
): Promise<boolean> {
  const init = rtkInitFor(providerName);
  if (init === undefined) {
    log.debug({ providerName }, 'rtk seed skipped: provider has no rtk-native mode');
    // Nothing to do for this provider, ever — record it so siblings do not re-derive it.
    return true;
  }
  const meta = getCliProviderMetadata(providerName);
  if (meta.authConfigPaths.length === 0) {
    log.debug({ providerName }, 'rtk seed skipped: provider has no auth config paths');
    return true;
  }
  // An image whose rtk cannot run the CLI's hook has rtk taken back OUT rather than left
  // alone: a seed for an earlier image of this task may have written the hook, and codex
  // blocks every shell command on one its rtk rejects. rtk's own uninstall removes only what
  // its init wrote, and changes nothing in a volume it never seeded.
  const answer = await probeRtkHook(image, init.hookAgent, runner);
  const supported = answer === true;
  // No answer prepares the volume as for an rtk without the hook, and records nothing, so the
  // next dispatch asks again.
  const answered = answer !== null;
  const initArgs = supported ? init.args : [...init.args, '--uninstall'];

  const mounts: DockerVolumeMount[] = meta.authConfigPaths.map((raw, idx) => ({
    source: cliAuthTaskVolumeName(taskId, providerName, idx),
    target: expandTildeToSandbox(raw),
    readOnly: false,
  }));

  // The container is root so it can repair a volume an older task left root-owned, but the
  // seed itself runs as the sandbox user — `rtk init` takes seconds and a sibling agent
  // booting against root-owned config in that window dies on it (see asSandboxUser).
  //
  // Both failure modes exit with their own code so the worker can tell them apart from
  // success, which is the whole point: the missing-binary one (that mistake hid stale
  // per-CLI sandbox images during rtk integration testing) and rtk init's own. The chown
  // still runs in between — a seed that failed halfway must not leave root-owned files
  // behind — so the status is carried in a variable rather than exiting on the spot.
  const initCommand = `rtk init -g ${initArgs.map(shellQuote).join(' ')}`;
  const script =
    `${SANDBOX_USER_PREFIX_INIT}; ` +
    `${repairOwnership(SANDBOX_USER_HOME)}; ` +
    `command -v rtk >/dev/null 2>&1 || { echo "rtk: binary missing in sandbox image" >&2; exit ${RTK_HELPER_MISSING_BINARY_EXIT}; }; ` +
    // `rtk_code=$?` must be the FIRST statement of the else branch: `$?` there is rtk's own
    // status, and any command in front of it — an assignment included — overwrites it with 0.
    `if ${asSandboxUser(`env HOME=${shellQuote(SANDBOX_USER_HOME)} ${initCommand}`)}; then rtk_failed=0; else rtk_code=$?; rtk_failed=1; echo "rtk init exit=$rtk_code" >&2; fi; ` +
    `${repairOwnership(SANDBOX_USER_HOME)}; ` +
    `[ "$rtk_failed" = 0 ] || exit ${RTK_HELPER_INIT_FAILED_EXIT}; ` +
    `exit 0`;

  const result = await runner.run({
    image: HELPER_IMAGE,
    cmd: ['sh', '-c', script],
    mounts,
    entrypoint: '',
    user: 'root',
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (result.exitCode === RTK_HELPER_MISSING_BINARY_EXIT) {
    log.warn(
      { taskId, providerName },
      'rtk seed skipped: rtk binary missing in sandbox image — rebuild via pnpm sandbox:build and recompose per-CLI images',
    );
    // A missing binary will not appear mid-task; record it so the warning is logged once
    // rather than once per invocation of the fan-out.
    return answered;
  }
  if (result.exitCode === RTK_HELPER_INIT_FAILED_EXIT && !supported) {
    // Unlike a failed seed, a failed removal can leave a hook that blocks the CLI, so it is
    // not recorded and the next invocation tries again.
    log.warn(
      { taskId, providerName, image, rtkExitCode: rtkExitCode(result.stderr) },
      'rtk removal failed — retrying at the next invocation',
    );
    return false;
  }
  if (result.exitCode === RTK_HELPER_INIT_FAILED_EXIT) {
    log.warn(
      { taskId, providerName, args: initArgs, rtkExitCode: rtkExitCode(result.stderr) },
      'rtk init failed — this CLI runs without rtk for the rest of the task',
    );
    // A rejected flag combination or a broken rtk will not repair itself mid-task, so record
    // it: one warning per task rather than one per invocation of a fan-out.
    return answered;
  }
  if (result.exitCode !== 0) {
    log.warn(
      { taskId, providerName, exitCode: result.exitCode },
      'rtk seed helper exited non-zero',
    );
    return false;
  }
  if (!supported) {
    log.warn(
      { taskId, providerName, image, hookAgent: init.hookAgent },
      "rtk taken out of the task auth volume: the task's image runs an rtk without this CLI's hook",
    );
    return answered;
  }
  // RTK 1.0.1 exits zero even when comments in Gemini's settings prevent the patch.
  // Leave the preparation unapplied so the next dispatch can retry.
  if (
    providerName === 'gemini' &&
    (result.stdout.includes('settings.json: NOT patched') ||
      result.stderr.includes('settings.json: NOT patched'))
  ) {
    log.warn(
      { taskId, providerName, code: 'rtk_settings_not_patched' },
      'rtk did not register the Gemini hook — retrying at the next invocation',
    );
    return false;
  }
  log.info({ taskId, providerName, args: initArgs }, 'rtk seeded in task auth volume');
  return answered;
}

/** Merge `mcpServers` into the gemini task auth volume's settings.json
 *  (path index 1 == ~/.gemini). Gemini reads MCP server config from the SAME
 *  file that holds `selectedAuthType`, so writing the MCP config as an
 *  extraFile bind-mount overlays — and obscures — the auth-volume's
 *  settings.json, leaving the CLI without an auth method. Doing the merge
 *  on-volume preserves the auth fields and any other keys (rtk hooks,
 *  folderTrust, etc) that earlier seed steps wrote.
 *
 *  RECONCILES from a marker, exactly like {@link mergeCliMcpIntoTaskVolume}: the names Haive
 *  wrote last time are removed and the current set added, so a surface that shrinks actually
 *  shrinks and — the reason it matters — a `toolProfile: 'none'` invocation can take it to
 *  nothing. A purely additive merge could add a surface but never take one away, while the
 *  volume outlives the invocation. Haive's reserved names and the marker's names are removed;
 *  every other entry copied in with the user's gemini settings is kept.
 *
 *  `clear` only says "run even though the map is empty"; the reconcile is the same either way.
 *
 *  Best-effort: failures are logged and the spawn proceeds — the user sees the MCP-related
 *  error from the CLI rather than a hard worker failure. */
export function mergeGeminiMcpIntoSettings(
  taskId: string,
  mcpServers: Record<string, unknown>,
  runner: DockerRunner = defaultDockerRunner,
  opts: { clear?: boolean; maxBytes?: number } = {},
): Promise<boolean> {
  const content = JSON.stringify(mcpServers);
  const clear = opts.clear === true;
  return applyAuthPreparationOnce(
    geminiMcpMergeRuns,
    `${taskId}|gemini|mcp`,
    // The MODE is part of the identity: a clear and an empty no-op both carry `{}`, so a key
    // on the content alone would let the recorded no-op skip a later clear.
    contentKey(`${clear ? 'clear' : 'merge'}|${content}`),
    () =>
      withGeminiSettingsLock(cliAuthTaskVolumeName(taskId, 'gemini', 1), () =>
        mergeGeminiMcpIntoSettingsUnlocked(
          taskId,
          mcpServers,
          content,
          clear,
          runner,
          opts.maxBytes,
        ),
      ),
  );
}

async function mergeGeminiMcpIntoSettingsUnlocked(
  taskId: string,
  mcpServers: Record<string, unknown>,
  mcpJson: string,
  clear: boolean,
  runner: DockerRunner,
  maxBytes?: number,
): Promise<boolean> {
  if (Object.keys(mcpServers).length === 0 && !clear) return true;
  const meta = getCliProviderMetadata('gemini');
  // Index 1 is `~/.gemini` per shared catalog; skip if absent for some
  // reason (would mean the catalog drifted).
  if (meta.authConfigPaths.length < 2) return true;
  const taskVol = cliAuthTaskVolumeName(taskId, 'gemini', 1);
  // Not applied — the volume may exist by the time the next invocation asks.
  if (!(await runner.volumeExists(taskVol))) return false;

  // Quote the complete program as one shell word, including incoming server data.
  // The merge runs as the sandbox user so settings.json stays readable to sibling agents.
  const program = `
const fs = require("fs");
const path = "/vol/settings.json";
${USER_SETTINGS_READER}
${USER_SETTINGS_WRITER}
${MCP_MARKER_READER}
const cur = readUserSettings(path, { allowMissing: true, maxBytes: ${maxBytes ?? GEMINI_SETTINGS_READ_LIMIT} });
const incoming = ${JSON.stringify(mcpJson)};
const servers = JSON.parse(incoming);
// Newline escapes below are written with a DOUBLED backslash: this program is built from a
// TS template literal, where a single backslash escape becomes a real newline and breaks the
// string literal it sits in. The helper then exits non-zero and the best-effort merge
// swallows it, so gemini loses its MCP servers silently.
const marker = "/vol/${MCP_MANAGED_MARKER}";
const merged = { ...(cur.mcpServers || {}) };
const previous = readManagedMarker(marker, ${maxBytes ?? MCP_MARKER_READ_LIMIT}).split("\\n").filter(Boolean);
const names = Object.keys(servers);
const added = names.filter(name => !Object.hasOwn(merged, name));
const managed = [...${JSON.stringify(managedMcpServerNames())}, ...previous];
for (const name of managed) delete merged[name];
Object.assign(merged, servers);
cur.mcpServers = merged;
function publishMarker(entries) {
  const nextMarker = marker + ".haive-" + require("node:crypto").randomUUID();
  try {
    fs.writeFileSync(nextMarker, entries.join("\\n"), { flag: "wx", mode: 0o600 });
    try { fs.renameSync(nextMarker, marker); }
    catch (error) {
      // A file cannot replace a directory. Preserve its contents outside the marker path.
      if (error.code !== "EISDIR") throw error;
      fs.renameSync(marker, nextMarker + ".directory");
      fs.renameSync(nextMarker, marker);
    }
  } finally { fs.rmSync(nextMarker, { force: true }); }
}
// A retry can harmlessly delete an absent name, but cannot reclaim an unmarked server.
// Keep previous ownership and claim only absent additions until settings land, so a
// failed rename never authorizes deleting a user's existing entry.
writeUserSettings(path, cur, () => publishMarker([...new Set([...previous, ...added])]));
publishMarker(names);
`;
  const script = `
set -e
${SANDBOX_USER_PREFIX_INIT}
mkdir -p /vol
${repairOwnership('/vol')}
cd /vol
${asSandboxUser('node')} -e ${shellQuote(program)}
chown 1000:1000 /vol/settings.json /vol/${MCP_MANAGED_MARKER}
`;

  const result = await runner.run({
    image: HELPER_IMAGE,
    cmd: ['sh', '-c', script],
    mounts: [{ source: taskVol, target: '/vol', readOnly: false }],
    entrypoint: '',
    user: 'root',
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  warnMarkerRefusal(taskVol, result.stderr);
  if (result.timedOut || result.exitCode !== 0) {
    const error = result.timedOut ? undefined : geminiUserSettingsError(result.exitCode);
    log.warn(
      { taskId, exitCode: result.exitCode, kind: error?.kind },
      error
        ? `Gemini MCP merge refused ${error.kind} in settings.json`
        : 'gemini mcp merge helper exited non-zero',
    );
    return false;
  }
  log.info(
    { taskId, count: Object.keys(mcpServers).length, clear },
    'merged mcpServers into gemini settings.json',
  );
  return true;
}

/** Names Haive wrote into the CLI's own MCP config last time, one per line. Lives in the
 *  per-task auth volume, so it dies with the task. */
const MCP_MANAGED_MARKER = '.haive-mcp-managed';

function markerReaderCommand(maxBytes: number): string {
  return shellQuote(`
const fs = require("node:fs");
${VOLUME_TEXT_READER}
${MCP_MARKER_READER}
process.stdout.write(readManagedMarker(process.argv[1], ${maxBytes}));
`);
}

function warnMarkerRefusal(taskVol: string, stderr = '', marker = MCP_MANAGED_MARKER): void {
  if (!stderr) return;
  const lines = new Set(stderr.split('\n'));
  for (const reason of ['marker_non_regular', 'marker_size_limit']) {
    if (lines.has(`haive-mcp: ${reason}`)) {
      log.warn({ taskVol, reason, marker }, 'Ignoring invalid auth volume marker');
    }
  }
}

// One line even for a project name containing a newline. Only the helper emits these lines.
function mcpAddFailure(name: string): string {
  return `haive-mcp: add ${JSON.stringify(name).slice(1, -1)} failed`;
}

const cliMcpScope = (taskId: string, providerName: string): string =>
  `${taskId}|${providerName}|cli-mcp`;

/** Owned by one caller; filled even when its helper is coalesced with a sibling's. */
export interface CliMcpMergeDiagnostics {
  failedNames: readonly string[];
}
interface CliMcpMergeResult extends CliMcpMergeDiagnostics {
  applied: boolean;
}

/**
 * Write Haive's MCP servers into the task auth volume using the CLI's OWN `mcp add`.
 *
 * grok keeps MCP servers in the same file as everything else it knows —
 * `~/.grok/config.toml` also holds `[[marketplace.sources]]` and `[plugins]`
 * and that file sits INSIDE the auth-volume mount. Bind-mounting an
 * MCP-only body over it does two silent kinds of damage. Docker materialises the missing mount
 * target inside the volume as a ROOT-owned stub that outlives the container, so the next
 * invocation that writes config as uid 1000 dies with `Permission denied (os error 13)` — that is
 * exactly how `01b-install-plugins` failed on grok. And for as long as the bind is in place it
 * HIDES the plugin registration, so the LSP plugins the step installed never load.
 *
 * Letting each CLI write its own config also keeps Haive out of the business of merging someone
 * else's TOML, which would drift the moment either format changes.
 *
 * Reconciles rather than only adding: the MCP surface varies per invocation (a rag-only mining
 * run, a step with no browser), and a server left behind points at a proxy script that is no
 * longer bind-mounted. Marker names and reserved Haive names are removed first and the current set
 * re-added — `mcp add` is add-or-update, so a survivor costs one redundant write and no
 * membership test.
 *
 * Repairs ownership as root, then runs the CLI's own `mcp` calls as the sandbox user and chowns
 * again as a safety net: same shape as {@link seedRtkInTaskVolume}, and the repair pass is what
 * fixes a root-owned stub left in the volume by a task that started before this existed.
 *
 * MCP commands are best-effort, like {@link mergeGeminiMcpIntoSettings}. A missing
 * server degrades a run. Required custom and integration failures are handled by the resolver.
 */
export async function mergeCliMcpIntoTaskVolume(
  taskId: string,
  providerName: CliProviderName,
  image: string | null,
  requested: McpServerSpec[],
  runner: DockerRunner = defaultDockerRunner,
  diagnostics?: CliMcpMergeDiagnostics,
  maxMarkerBytes: number = MCP_MARKER_READ_LIMIT,
): Promise<boolean> {
  // Warn once per dispatch even when another caller already applied the usable servers.
  const servers = requested.filter((server) => acceptsMcpServerName(providerName, server.name));
  const skipped = requested.length - servers.length;
  if (skipped > 0) {
    log.warn({ taskId, providerName, skipped }, 'skipped MCP servers with unsupported names');
  }
  // The surface is the same for siblings of one fan-out. Include it in the key
  // so only byte-equivalent preparations coalesce or skip; a genuinely different
  // surface still runs its own reconciliation.
  const surfaceKey = contentKey(JSON.stringify({ image, servers }));
  const scope = cliMcpScope(taskId, providerName);
  const success: CliMcpMergeResult = { applied: true, failedNames: [] };
  const result = await applyAuthPreparationOnce(
    cliMcpMergeRuns,
    scope,
    surfaceKey,
    () =>
      mergeCliMcpIntoTaskVolumeUnlocked(
        taskId,
        providerName,
        image,
        servers,
        runner,
        maxMarkerBytes,
      ),
    success,
    (result) => result.applied,
  );
  if (diagnostics) diagnostics.failedNames = result.failedNames;
  return result.applied;
}

async function mergeCliMcpIntoTaskVolumeUnlocked(
  taskId: string,
  providerName: CliProviderName,
  image: string | null,
  servers: McpServerSpec[],
  runner: DockerRunner,
  maxMarkerBytes: number,
): Promise<CliMcpMergeResult> {
  if (providerName === 'codex')
    throw new Error('Codex MCP must be delivered in its private run home');
  const meta = getCliProviderMetadata(providerName);
  // Index 0 is grok's own home dir (`~/.grok`); Codex prepares its private run home instead.
  const authPath = meta.authConfigPaths[0];
  if (!authPath) return { applied: true, failedNames: [] };
  if (!image) {
    log.warn(
      { taskId, providerName },
      'mcp merge skipped: no sandbox image resolved, so the CLI binary is unreachable',
    );
    // Not applied: the image is resolved per invocation and a later one may have it.
    return { applied: false, failedNames: [] };
  }
  const taskVol = cliAuthTaskVolumeName(taskId, providerName, 0);
  // ensureTaskAuthVolumes (via resolveAuthMounts) is what creates this, and it must have run
  // first — creating the volume here would leave it without the readiness marker, so that call
  // would then RECREATE it and discard the servers just written. Warn rather than return quietly:
  // the symptom of a reversed call order is an agent with no MCP tools and nothing in the log.
  if (!(await runner.volumeExists(taskVol))) {
    log.warn(
      { taskId, providerName, taskVol },
      'mcp merge skipped: task auth volume does not exist yet — resolveAuthMounts must run first',
    );
    return { applied: false, failedNames: [] };
  }

  const home = expandTildeToSandbox(authPath);
  const marker = `${home}/${MCP_MANAGED_MARKER}`;
  const exec = shellQuote(meta.defaultExecutable);
  const quotedMarker = shellQuote(marker);
  // Every CLI call runs as the sandbox user with its own HOME, so the config file it writes
  // is owned by the uid that has to read it — a sibling agent booting mid-merge sees a file
  // it can open. Only the repair and the marker write need root.
  const runCli = asSandboxUser(`env HOME=${shellQuote(SANDBOX_USER_HOME)} ${exec}`);

  const script = [
    'set -u',
    SANDBOX_USER_PREFIX_INIT,
    'add_failed=0',
    repairOwnership(home),
    ...managedMcpServerNames().map(
      (name) => `${runCli} mcp remove ${shellQuote(name)} </dev/null >/dev/null 2>&1 || true`,
    ),
    // Grok's image need not have Node. Count the bounded snapshot before reading names
    // so even trailing newlines count, and, with GNU dd, refuse links again at open if the marker moved.
    `if [ -L ${quotedMarker} ] || { [ -e ${quotedMarker} ] && [ ! -f ${quotedMarker} ]; }; then`,
    '  echo "haive-mcp: marker_non_regular" >&2',
    `elif [ -f ${quotedMarker} ]; then`,
    '  previous=$(mktemp) || exit 2',
    `  trap 'rm -f -- "$previous"' EXIT`,
    // nofollow, nonblock and status=none are GNU dd flags that busybox dd refuses. Without them,
    // head reads the file the tests above found regular, as the earlier builtin read did.
    '  if dd if=/dev/null iflag=nofollow,nonblock,count_bytes count=0 status=none 2>/dev/null; then',
    `    ${asSandboxUser('dd')} if=${quotedMarker} iflag=nofollow,nonblock,count_bytes count=${maxMarkerBytes + 1} status=none > "$previous" || exit 2`,
    '  else',
    `    ${asSandboxUser('head')} -c ${maxMarkerBytes + 1} -- ${quotedMarker} > "$previous" || exit 2`,
    '  fi',
    '  size=$(wc -c < "$previous") || exit 2',
    `  if [ "$size" -gt ${maxMarkerBytes} ]; then`,
    '    echo "haive-mcp: marker_size_limit" >&2',
    '  else',
    '    while IFS= read -r name || [ -n "$name" ]; do',
    '      [ -n "$name" ] || continue',
    // A name added after the option separator also needs it on removal.
    '      case "$name" in -*) set -- -- "$name" ;; *) set -- "$name" ;; esac',
    `      ${runCli} mcp remove "$@" </dev/null >/dev/null 2>&1 || true`,
    '    done < "$previous"',
    '  fi',
    '  rm -f -- "$previous" || exit 2',
    '  trap - EXIT',
    'fi',
    ...servers.map((server) => {
      const argv = buildMcpAddArgv(providerName, server).map(shellQuote).join(' ');
      // Native diagnostics can echo credentials or look like another server's failure.
      const failure = shellQuote(mcpAddFailure(server.name));
      return `${runCli} ${argv} >/dev/null 2>&1 || { printf '%s\\n' ${failure} >&2; add_failed=1; }`;
    }),
    // Written by the root shell (the redirection is the shell's, not the CLI's) and owned
    // back by the trailing repair. Nothing but this module reads it, so the sub-second
    // window in which it is root-owned reaches no CLI.
    // Exit 1 is reserved for completed merges with failed adds.
    `next_marker=$(mktemp ${quotedMarker}.XXXXXX) || exit 2`,
    `trap 'rm -f -- "$next_marker"' EXIT`,
    servers.length > 0
      ? `printf '%s\\n' ${servers.map((s) => shellQuote(s.name)).join(' ')} > "$next_marker" || exit 2`
      : ': > "$next_marker" || exit 2',
    `if [ ! -L ${quotedMarker} ] && [ -d ${quotedMarker} ]; then mv -T -- ${quotedMarker} "$next_marker.directory" || exit 2; fi`,
    `mv -fT -- "$next_marker" ${quotedMarker} || exit 2`,
    repairOwnership(home),
    // Exits last, so the marker and the repair above still run when an add failed.
    'exit "$add_failed"',
  ].join('\n');

  const result = await runner.run({
    image,
    cmd: ['sh', '-c', script],
    mounts: [{ source: taskVol, target: home, readOnly: false }],
    entrypoint: '',
    user: 'root',
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  warnMarkerRefusal(taskVol, result.stderr);
  if (result.exitCode !== 0 || result.timedOut || result.error) {
    const lines = new Set(result.stderr.split('\n'));
    const failedNames = servers.map((s) => s.name).filter((name) => lines.has(mcpAddFailure(name)));
    log.warn(
      {
        taskId,
        providerName,
        exitCode: result.exitCode,
        timedOut: !!result.timedOut,
        // Presence only: the runner error can quote the helper's command line.
        runnerError: !!result.error,
        failedNames,
      },
      'mcp merge helper exited non-zero',
    );
    // Only the helper's final exit 1 accounts for every add. A timeout after an
    // optional failure leaves later required registrations unconfirmed.
    const complete = result.exitCode === 1 && !result.timedOut && !result.error;
    return { applied: false, failedNames: complete ? failedNames : [] };
  }
  log.info({ taskId, providerName, count: servers.length }, 'merged mcp servers into CLI config');
  return { applied: true, failedNames: [] };
}

/**
 * Write a whole MCP config file INTO the task auth volume.
 *
 * For a CLI whose MCP file holds nothing else (antigravity's `mcp_config.json`) there is no merge
 * to do — but the path still sits inside the auth-volume mount, so it must not be bind-mounted
 * over. See {@link mergeCliMcpIntoTaskVolume} for what a nested bind costs.
 *
 * Best-effort, same contract as the merges above.
 */
export function writeMcpFileIntoTaskVolume(
  taskId: string,
  providerName: CliProviderName,
  containerPath: string,
  content: string,
  runner: DockerRunner = defaultDockerRunner,
): Promise<boolean> {
  return applyAuthPreparationOnce(
    mcpFileWriteRuns,
    `${taskId}|${providerName}|mcp-file|${containerPath}`,
    contentKey(content),
    () => writeMcpFileIntoTaskVolumeUnlocked(taskId, providerName, containerPath, content, runner),
  );
}

async function writeMcpFileIntoTaskVolumeUnlocked(
  taskId: string,
  providerName: CliProviderName,
  containerPath: string,
  content: string,
  runner: DockerRunner,
): Promise<boolean> {
  const meta = getCliProviderMetadata(providerName);
  const authPath = meta.authConfigPaths[0];
  if (!authPath) return true;
  const home = expandTildeToSandbox(authPath);
  if (!containerPath.startsWith(`${home}/`)) {
    log.warn(
      { taskId, providerName, containerPath, home },
      'mcp file write skipped: path is not inside the auth volume mount',
    );
    return true;
  }
  const taskVol = cliAuthTaskVolumeName(taskId, providerName, 0);
  if (!(await runner.volumeExists(taskVol))) return false;

  const relDir = containerPath.slice(0, containerPath.lastIndexOf('/'));
  // No privilege drop here, unlike the two merges: this payload is one `printf` and the
  // file is root-owned for the microseconds before the chown, where `rtk init` and a string
  // of `mcp add` calls hold it for seconds. The leading repair still runs, because a volume
  // an older task left root-owned would otherwise fail the write itself.
  const script = [
    'set -e',
    `mkdir -p ${shellQuote(relDir)}`,
    repairOwnership(home),
    `printf '%s' ${shellQuote(content)} > ${shellQuote(containerPath)}`,
    `chown -R ${SANDBOX_UID}:${SANDBOX_GID} ${shellQuote(home)}`,
  ].join('\n');

  const result = await runner.run({
    image: HELPER_IMAGE,
    cmd: ['sh', '-c', script],
    mounts: [{ source: taskVol, target: home, readOnly: false }],
    entrypoint: '',
    user: 'root',
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    log.warn(
      { taskId, providerName, containerPath, exitCode: result.exitCode },
      'mcp file write helper exited non-zero',
    );
    return false;
  }
  log.info({ taskId, providerName, containerPath }, 'wrote mcp config into task auth volume');
  return true;
}

/** Should the task copy's credential replace the user volume's?
 *
 *  The mtime test is the one that is easy to get wrong. A task volume starts as a byte copy
 *  of the user volume (`cp -a`, so mtimes carry over) and normally only the in-task CLI
 *  writes to it, which tempts the shortcut "a differing token means the CLI rotated it, so
 *  the task copy is newer". That is FALSE whenever the user volume is rewritten while the
 *  task is still in flight — a mid-task re-login, or an operator repairing a rotted token
 *  by hand. Both leave a task copy that differs and is OLDER, and syncing it back would
 *  overwrite a fresh login with a dead token: this function's own failure mode, inverted.
 *
 *  So: last writer wins, by mtime. A tie means the CLI never touched the file and there is
 *  nothing to carry back. An empty or unparseable task token is never written, because the
 *  thing at stake is the user's login and leaving it alone is always survivable. */
export function shouldSyncAuthBack(
  taskToken: string | null,
  userToken: string | null,
  taskMtimeMs: number | null,
  userMtimeMs: number | null,
): boolean {
  if (taskToken === null || taskToken.length === 0) return false;
  if (taskToken === userToken) return false;
  if (taskMtimeMs === null) return false;
  return userMtimeMs === null || taskMtimeMs > userMtimeMs;
}

/** Copy any credential the in-task CLI refreshed back onto the user auth volume, before
 *  the task volume is destroyed.
 *
 *  Without this the user volume keeps the exact token the task consumed and rots: codex
 *  rotates its OAuth tokens single-use, so once an in-task run refreshes, the user
 *  volume's copy is dead. Observed: a user volume 10 days and three in-task refreshes
 *  behind, which silently killed the usage meter (the poller reads the USER volume) and
 *  hands the next task an already-consumed refresh token.
 *
 *  Scope is deliberately narrow — only the files in CLI_CREDENTIAL_FILES, i.e. the
 *  credentials the CLIs refresh in place. Never a blanket copy of the volume: that would
 *  push per-task mutations (rtk seeds, the gemini MCP merge) onto the user's own settings.
 *
 *  That registry is NOT the usage-metering map, which is what this used to read. Keying
 *  the sync on USAGE_PROVIDERS silently meant "we only protect the credential of a CLI
 *  that also exposes a usage endpoint" — so grok, which has no such endpoint, was skipped
 *  and its refreshed token was dropped on every teardown until grok deleted auth.json
 *  outright. Add a CLI to CLI_CREDENTIAL_FILES, not to USAGE_PROVIDERS, to cover it here.
 *
 *  Best-effort by contract. Every failure is logged and swallowed so a teardown never
 *  fails on it. Teardown waits up to 30 seconds for authentication. Callers must honor
 *  retainTaskCopy on an unverifiable source or retryable failure before removing copies. */
export async function syncRefreshedAuthToUserVolumes(
  db: Database,
  taskId: string,
  runner: DockerRunner = defaultDockerRunner,
  lockWaitMs = 30_000,
  allowUnlabeled = true,
): Promise<{ retainTaskCopy: boolean }> {
  let retainTaskCopy = false;
  const ledger = { missingProvider: false };
  for (const provider of await taskAuthProviders(db, taskId, ledger)) {
    const outcome = { retry: false };
    await syncProviderAuthBack(taskId, provider, db, runner, lockWaitMs, outcome, allowUnlabeled);
    retainTaskCopy ||= outcome.retry;
  }
  // SET NULL loses even the CLI name of a deleted provider. Inspect every existing
  // copy instead of letting an empty provider loop authorize destructive cleanup.
  if (ledger.missingProvider) {
    for (const meta of CLI_PROVIDER_LIST) {
      for (let idx = 0; idx < meta.authConfigPaths.length; idx++) {
        const taskVol = cliAuthTaskVolumeName(taskId, meta.name, idx);
        try {
          if (!(await runner.volumeExists(taskVol, { throwOnFailure: true }))) continue;
          const label = await runner.volumeLabel?.(taskVol, AUTH_SOURCE_LABEL);
          const retained = await retainUnresolvedAuthCopy(taskId, meta.name, idx, runner, label);
          retainTaskCopy ||= retained;
        } catch {
          retainTaskCopy = true;
          warnAuthCopyOnce(
            taskVol,
            'unresolved_auth_source_lookup_failed',
            { taskId, provider: meta.name, retained: true },
            'keeping task auth copy; unresolved source inspection failed',
          );
        }
      }
    }
  }
  return { retainTaskCopy };
}

/** A lost provider has no trustworthy lock/target. Read only; never recover to a
 * sibling merely because it currently shares the old volume. Unknown bytes survive. */
async function retainUnresolvedAuthCopy(
  taskId: string,
  provider: CliProviderName,
  idx: number,
  runner: DockerRunner,
  label: string | null | undefined,
): Promise<boolean> {
  if (label === NO_SOURCE_SENTINEL && provider !== 'grok') return false;
  const taskVol = cliAuthTaskVolumeName(taskId, provider, idx);
  if (provider === 'codex') {
    const mirrored = await mirrorCodexCredentials(taskVol, runner);
    if (mirrored === false) return true;
  }
  const relPath = credentialRelPath(provider, idx);
  if (relPath) {
    try {
      const raw = await readAuthFile(taskVol, relPath, runner);
      if (raw === null) return false;
    } catch (err) {
      // With no source, neither a non-regular path nor an oversized file proves the copy empty.
      if (!(err instanceof NonRegularVolumeFileError || err instanceof VolumeFileLimitError))
        throw err;
    }
  }
  warnAuthCopyOnce(
    taskVol,
    'unresolved_auth_source',
    { taskId, provider, retained: true },
    'keeping task auth copy; credential source cannot be verified',
  );
  return true;
}

/** Read actual rows from the ledger; a CLI name alone cannot identify an auth scope. */
async function taskAuthProviders(
  db: Database,
  taskId: string,
  ledger?: { missingProvider: boolean },
): Promise<AuthSyncProvider[]> {
  const used = await db
    .selectDistinct({ providerId: schema.cliInvocations.cliProviderId })
    .from(schema.cliInvocations)
    .where(eq(schema.cliInvocations.taskId, taskId));
  const providers: AuthSyncProvider[] = [];
  for (const { providerId } of used) {
    if (!providerId) {
      if (ledger) ledger.missingProvider = true;
      continue;
    }
    const provider = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, providerId),
      columns: {
        id: true,
        userId: true,
        name: true,
        isolateAuth: true,
        authMode: true,
        createdAt: true,
      },
    });
    if (provider) providers.push(provider);
    else if (ledger) ledger.missingProvider = true;
  }
  return providers;
}

/** Provider identity the auth sync needs: enough to resolve the user volume
 *  (resolveCliAuthUserVolumeName) and to pick the credential file out of the registry. */
export interface AuthSyncProvider {
  id: string;
  userId: string;
  name: CliProviderName;
  authMode: AuthMode;
  isolateAuth: boolean;
  /** Read under the auth lock for the pre-label transition only. */
  createdAt?: Date;
}

const CODEX_LOGIN_WAIT_MS = 15_000;
const CODEX_RELEASE_WAIT_MS = 60_000;

async function verifyCodexCopy(
  db: Database,
  provider: AuthSyncProvider,
  taskId: string,
  runner: DockerRunner,
  recovery = false,
) {
  const taskVol = cliAuthTaskVolumeName(taskId, 'codex', 0);
  const volume = cliAuthScope(provider);
  const ledger = { missingProvider: false };
  const rows = (await taskAuthProviders(db, taskId, ledger)).filter((p) => p.name === 'codex');
  const current = rows.find((p) => (recovery ? cliAuthScope(p) === volume : p.id === provider.id));
  if (
    !current ||
    current.userId !== provider.userId ||
    current.authMode !== provider.authMode ||
    cliAuthScope(current) !== volume
  )
    throw new CliAuthRetryableError('cli_auth_probe_unknown');
  const label = await runner.volumeLabel?.(taskVol, AUTH_SOURCE_LABEL);
  const identity = authSourceIdentity(
    { ...provider, providerName: 'codex', providerId: provider.id },
    0,
  );
  const refused =
    label === null
      ? rows.some((p) => cliAuthScope(p) !== volume || p.authMode !== provider.authMode) ||
        (await legacyAuthSourceUnchanged(db, taskId, rows, current, ledger.missingProvider))
      : authSourceLabelRefusal(label, identity);
  if (refused && label === null && !recovery) {
    // A copy from before source labels can still serve its own task. No
    // permanent mount in either direction without a proven history.
    warnAuthCopyOnce(
      taskVol,
      typeof refused === 'string' ? refused : 'ambiguous_provider_rows',
      { taskId, providerId: provider.id, provider: provider.name, retained: true },
      'unlabeled Codex task copy kept local, sync-back refused',
      'unlabeled',
    );
    return false;
  }
  if (refused) throw new CliAuthRetryableError('cli_auth_probe_unknown');
  // A two-way carry requires coverage in both directions.
  const destinations = async (name: string) =>
    labelledDestinations('codex', await runner.volumeLabel?.(name, LOGIN_DESTINATIONS_LABEL));
  const source = await destinations(volume),
    copy = await destinations(taskVol);
  if (!coversDestinations(copy, source) || !coversDestinations(source, copy))
    throw new CliAuthRetryableError('cli_auth_probe_unknown');

  return true;
}

async function codexScope(
  db: Database,
  provider: AuthSyncProvider,
  runner: DockerRunner,
  owner?: Pick<CodexLogin, 'taskId' | 'invocationId'>,
  waitMs = 0,
  guard?: CodexScope['guard'],
  signal?: AbortSignal,
  pickup = false,
) {
  const live = async () =>
    liveCodexClaims(
      await db.query.cliInvocations.findMany({
        columns: { id: true, endedAt: true, supersededAt: true },
        where: and(
          isNotNull(schema.cliInvocations.startedAt),
          isNull(schema.cliInvocations.endedAt),
          isNull(schema.cliInvocations.supersededAt),
          inArray(
            schema.cliInvocations.taskId,
            db
              .select({ id: schema.tasks.id })
              .from(schema.tasks)
              .where(eq(schema.tasks.userId, provider.userId)),
          ),
        ),
      }),
    );

  const scope = {
    volume: cliAuthScope(provider),
    active: owner ? await live() : undefined,
    guard,
    signal,
    taskId: owner?.taskId,
    waitMs,
  };
  const drained = await drainCodexPublications(
    scope,
    runner,
    async (taskId) => {
      const taskVol = cliAuthTaskVolumeName(taskId, 'codex', 0);
      if (!(await runner.volumeExists(taskVol, { throwOnFailure: true }))) return null;
      await verifyCodexCopy(db, provider, taskId, runner, true);
      return taskVol;
    },
    live,
    owner,
  );
  if (!drained) {
    if (!pickup) throw new CodexLoginBusyError();
    // Pickup can precede the core image rebuild. Launch checks again.
    log.warn({ taskId: owner?.taskId }, 'Could not list pending Codex publications at pickup');
    return;
  }
  return scope;
}

/** Dispatch and harvest resolve the same permanent volume. Never let a task
 * label choose a mount by name. A login change, moved provider or sign-out
 * between ensure and launch must not send a token into another scope. */
export function codexLoginForRun(
  db: Database,
  provider: AuthSyncProvider,
  taskId: string,
  invocationId: string,
  runner: DockerRunner = defaultDockerRunner,
  releaseWaitMs = CODEX_RELEASE_WAIT_MS,
  loginWaitMs = CODEX_LOGIN_WAIT_MS,
): CodexLogin {
  return {
    taskId,
    invocationId,
    apiKey: provider.authMode === 'api_key',
    async withLock(run, mode, signal) {
      // The settings volume of a key-only gateway may have no destinations
      // label. There is no OAuth login to reconcile, reserve or publish.
      if (provider.authMode === 'api_key') return run();
      const volume = cliAuthScope(provider);
      const waitMs = mode === 'mirror' ? releaseWaitMs : loginWaitMs;
      // The singleton worker orders the liveness snapshot and marker I/O locally.
      // Sign-out and settings edits share the advisory lock only until create
      // pins the checked volumes. No Docker helper runs under that lock.
      const timeout = AbortSignal.timeout(waitMs);
      const underLock = async <T>(
        work: (release: CliAuthLock) => Promise<T>,
        cancel?: AbortSignal,
        publication = false,
      ) => {
        const release = await waitForCliAuthLock(db, volume, waitMs, ...(cancel ? [cancel] : []));
        if (!release) throw new CodexLoginBusyError();
        try {
          cancel?.throwIfAborted();
          if (
            !(await codexTerminalScopeAllows(
              db,
              volume,
              mode === 'mirror' || publication ? 'publication' : 'admission',
              mode === 'mirror' || publication,
            ))
          )
            throw new CodexLoginBusyError();
          return await work(release);
        } finally {
          await release();
        }
      };
      const verify = async (copy?: string) => {
        if (!(await runner.volumeExists(volume, { throwOnFailure: true }))) {
          if (mode === 'check' && !copy) return false;
          throw new CliAuthRetryableError('cli_auth_probe_unknown');
        }
        if (!copy) return true;
        if (
          !(await runner.volumeExists(cliAuthTaskVolumeName(copy, 'codex', 0), {
            throwOnFailure: true,
          }))
        )
          throw new CliAuthRetryableError('cli_auth_probe_unknown');
        return verifyCodexCopy(db, provider, copy, runner, copy !== taskId);
      };
      const guard: CodexScope['guard'] = (copy, cancel, publication) => (create) =>
        underLock(
          async (release) => {
            if (!(await verify(copy))) return null;
            await release.assertHeld();
            cancel?.throwIfAborted();
            return create();
          },
          cancel,
          publication,
        );
      // Pickup precedes the sandbox watcher. A sequence can also
      // release after its last sandbox watcher has stopped.
      const watch = !signal && mode !== 'refresh' ? watchSupersededRun(invocationId) : undefined;
      signal ??= watch?.signal;
      let entered = false;
      try {
        return await locks.request(
          'codex:' + volume,
          { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
          async () => {
            entered = true;
            const allowed = await underLock(
              async (release) => {
                const verified = await verify(mode === 'check' ? undefined : taskId);
                await release.assertHeld();
                return verified;
              },
              signal,
              true,
            );
            if (!allowed) return run();
            const scope = await codexScope(
              db,
              provider,
              runner,
              { taskId, invocationId },
              waitMs,
              guard,
              signal,
              mode === 'check',
            );
            // Owed publications may drain first; neither that role nor its scope admits a new run.
            await underLock(async () => {}, signal);
            return run(scope);
          },
        );
      } catch (err) {
        signal?.throwIfAborted();
        if (!entered && timeout.aborted) throw new CodexLoginBusyError();
        throw err;
      } finally {
        watch?.stop();
      }
    },
  };
}

/** An unlabeled copy has no recorded baseline. Require a complete ledger, old provider
 * rows and no later scope change, including a change away and back. PATCH is the only
 * authMode/isolateAuth writer; its strict audit stores the actually changed field names
 * as an array, with clock_timestamp(), in the SAME transaction as the locked row update.
 * General updated_at writers (builds, probes, model learning, boot repair) say nothing
 * about auth scope. Deleted providers lose their ledger FK, so missingProvider refuses
 * even when the lost row's CLI is no longer knowable. No generation baseline is invented.
 */
async function legacyAuthSourceUnchanged(
  db: Database,
  taskId: string,
  rows: AuthSyncProvider[],
  current: AuthSyncProvider,
  missingProvider: boolean,
): Promise<string | null> {
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { createdAt: true, userId: true },
  });
  const createdAt = task?.createdAt;
  if (
    missingProvider ||
    !createdAt ||
    !Number.isFinite(createdAt.getTime()) ||
    task.userId !== current.userId ||
    !rows.every(
      (row) =>
        row.userId === task.userId &&
        row.createdAt &&
        Number.isFinite(row.createdAt.getTime()) &&
        row.createdAt <= createdAt,
    )
  )
    return 'legacy_auth_scope_changed';

  if (createdAt < LEGACY_AUTH_AUDIT_FLOOR) return 'legacy_audit_history_unavailable';

  const ids = rows.map((row) => row.id);
  const events = await db
    .select({
      action: schema.auditEvents.action,
      targetId: schema.auditEvents.targetId,
      metadata: schema.auditEvents.metadata,
    })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.targetType, 'cli_provider'),
        gte(schema.auditEvents.createdAt, createdAt),
        or(
          and(
            inArray(schema.auditEvents.targetId, ids),
            eq(schema.auditEvents.action, 'cli_provider.update'),
          ),
          and(
            eq(schema.auditEvents.actorUserId, current.userId),
            eq(schema.auditEvents.action, 'cli_provider.sign_out'),
          ),
        ),
      ),
    );
  for (const event of events) {
    const metadata =
      event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? (event.metadata as Record<string, unknown>)
        : {};
    if (event.action === 'cli_provider.update') {
      const fields = metadata.fields;
      if (
        !Array.isArray(fields) ||
        fields.some((field) => typeof field !== 'string') ||
        fields.includes('authMode') ||
        fields.includes('isolateAuth')
      )
        return 'legacy_auth_scope_changed';
    } else {
      // Sign-out's committed launch audit contains the login-set ids. It may precede
      // removal, so refusing is conservative, including a removed/recreated volume.
      if (event.targetId && ids.includes(event.targetId)) return 'legacy_auth_scope_changed';
      if (Array.isArray(metadata.setIds) && metadata.setIds.some((id) => ids.includes(id)))
        return 'legacy_auth_scope_changed';
      const clicked = event.targetId
        ? await db.query.cliProviders.findFirst({
            where: eq(schema.cliProviders.id, event.targetId),
          })
        : undefined;
      // A deleted clicked row or malformed history cannot prove an unrelated sign-out.
      if (!clicked || cliAuthScope(clicked) === cliAuthScope(current))
        return 'legacy_auth_scope_changed';
    }
  }
  return null;
}

/** Carry ONE provider's in-task credential back to its user volume, when the in-task CLI
 *  rotated it. Returns true only when bytes were actually written.
 *
 *  Split out of syncRefreshedAuthToUserVolumes so the mid-task harvest
 *  (usage-window/credential-harvest.ts) runs the identical rules. The guard ORDER is the
 *  whole safety argument — the task token must parse, then last-writer-wins by mtime, then
 *  copyAuthFileBack re-checks that ordering with `-nt` inside the container doing the copy —
 *  and a second copy of it elsewhere would drift from this one.
 *
 *  Teardown waits briefly for contenders. Harvest passes lockWaitMs=0 and retries next tick.
 *  Best-effort by contract: every failure is logged and swallowed. */
export async function syncProviderAuthBack(
  taskId: string,
  provider: AuthSyncProvider,
  db: Database,
  runner: DockerRunner = defaultDockerRunner,
  lockWaitMs = 30_000,
  outcome?: { retry: boolean; busy?: boolean },
  allowUnlabeled = false,
  limits: CodexAuthLimits = {},
): Promise<boolean> {
  const source = CLI_CREDENTIAL_FILES[provider.name];
  if (!source) return false;

  const ctx: ProviderAuthCtx = {
    userId: provider.userId,
    providerId: provider.id,
    providerName: provider.name,
    authMode: provider.authMode,
    isolateAuth: provider.isolateAuth,
  };
  const taskVol = cliAuthTaskVolumeName(taskId, provider.name, source.authPathIdx);
  const userVol = userVolumeForCtx(ctx, source.authPathIdx);

  let release: CliAuthLock | null = null;
  try {
    release = await waitForCliAuthLock(db, cliAuthScope(provider), lockWaitMs);
    if (!release) {
      if (outcome) outcome.retry = outcome.busy = true;
      if (lockWaitMs > 0) {
        log.warn(
          { taskId, providerId: provider.id, provider: provider.name, taskVol, lockWaitMs },
          'auth sync-back skipped: authentication stayed busy',
        );
      }
      return false;
    }
    if (!(await runner.volumeExists(taskVol, { throwOnFailure: true }))) return false;
    // Re-read after waiting: a settings save holds both old and new scope locks.
    const ledger = { missingProvider: false };
    const rows = (await taskAuthProviders(db, taskId, ledger)).filter(
      (row) => row.name === provider.name,
    );
    const current = rows.find((row) => row.id === provider.id);
    const identity = (row: AuthSyncProvider) =>
      authSourceIdentity(
        {
          userId: row.userId,
          providerId: row.id,
          providerName: row.name,
          authMode: row.authMode,
          isolateAuth: row.isolateAuth,
        },
        source.authPathIdx,
      );
    const label = await runner.volumeLabel?.(taskVol, AUTH_SOURCE_LABEL);
    // No source was mounted at preparation. Grok may since have logged in inside
    // the task; that credential cannot be attributed, but must not be discarded.
    if (label === NO_SOURCE_SENTINEL) {
      if (provider.name === 'grok') {
        const retained = await retainUnresolvedAuthCopy(
          taskId,
          provider.name,
          source.authPathIdx,
          runner,
          label,
        );
        if (retained && outcome) outcome.retry = true;
      }
      return false;
    }
    if (!current) {
      const retained = await retainUnresolvedAuthCopy(
        taskId,
        provider.name,
        source.authPathIdx,
        runner,
        label,
      );
      if (retained && outcome) outcome.retry = true;
      return false;
    }
    const unlabeled = label === null;
    const sourceRefusal = unlabeled
      ? null
      : authSourceLabelRefusal(label ?? undefined, authSourceIdentity(ctx, source.authPathIdx));
    // An unreadable future contract remains unknown even if the provider also moved.
    let reason =
      sourceRefusal === 'unsupported_source_version'
        ? sourceRefusal
        : identity(current) !== authSourceIdentity(ctx, source.authPathIdx)
          ? 'provider_scope_changed'
          : null;
    if (!reason) {
      if (unlabeled && allowUnlabeled) {
        if (new Set(rows.map(identity)).size > 1) reason = 'ambiguous_provider_rows';
        else
          reason = await legacyAuthSourceUnchanged(
            db,
            taskId,
            rows,
            current!,
            ledger.missingProvider,
          );
      } else {
        reason = unlabeled ? 'unlabeled_source_unverified' : sourceRefusal;
      }
    }
    if (unlabeled) {
      if (reason && outcome) outcome.retry = true;
      warnAuthCopyOnce(
        taskVol,
        reason ?? 'legacy_transition',
        { taskId, providerId: provider.id, provider: provider.name, retained: Boolean(reason) },
        'unlabeled task auth copy; guarded transition checked',
        'unlabeled',
      );
    }
    if (reason) {
      const retained = provider.name === 'grok' || reason === 'unsupported_source_version';
      if (retained && outcome) outcome.retry = true;
      if (!unlabeled)
        warnAuthCopyOnce(
          taskVol,
          reason,
          {
            taskId,
            providerId: provider.id,
            provider: provider.name,
            retained,
          },
          'auth sync-back refused',
        );
      return false;
    }
    // A sign-out that won the lock must not be undone by a helper mount recreating it.
    if (!(await runner.volumeExists(userVol, { throwOnFailure: true }))) return false;
    await release.assertHeld();
    // Nor may a login move into a volume whose login goes further than the copy's was made for.
    if (keepsVolumeLogin(provider.name)) {
      const stored = await runner.volumeLabel?.(userVol, LOGIN_DESTINATIONS_LABEL);
      const copied = await runner.volumeLabel?.(taskVol, LOGIN_DESTINATIONS_LABEL);
      if (
        !coversDestinations(
          labelledDestinations(provider.name, copied),
          labelledDestinations(provider.name, stored),
        )
      ) {
        warnAuthCopyOnce(
          taskVol,
          'login_destinations_changed',
          { taskId, providerId: provider.id, provider: provider.name, retained: false },
          'auth sync-back refused',
        );
        return false;
      }
    }
    if (provider.name === 'grok' && provider.authMode === 'subscription') {
      // Admission's refusal must survive the failed invocation's settlement and
      // subsequent boots. Mtime alone cannot order two different login lineages.
      if (
        (await isTaskVolumeReady(taskVol, runner, userVol, source.relPath, true)) ===
        'recovery_required'
      ) {
        if (outcome) outcome.retry = true;
        warnAuthCopyOnce(
          taskVol,
          'grok_copy_lineage_unverified',
          { taskId, providerId: provider.id, retained: true },
          'keeping Grok recovery copy; re-run login and recover or retire the copy',
        );
        return false;
      }
    }
    if (provider.name === 'codex') {
      if (
        lockWaitMs === 0 &&
        provider.authMode === 'subscription' &&
        (await codexTerminalScopeAllows(db, userVol, 'publication', true))
      )
        await codexScope(db, provider, runner);
      const mirrored = await mirrorCodexCredentials(taskVol, runner);
      if (mirrored === false) {
        if (outcome) outcome.retry = true;
        return false;
      }
    }
    const codex = provider.name === 'codex' ? limits : undefined;
    const readCredential = async (volume: string) => {
      const raw = await readAuthFile(volume, source.relPath, runner, limits.maxAuthBytes);
      if (codex && raw && !withinCodexAuthDepth(raw, codex.maxAuthDepth ?? CODEX_AUTH_MAX_DEPTH))
        throw new VolumeFileLimitError(volume);
      return raw;
    };
    const taskRaw = await readCredential(taskVol);
    if (!taskRaw) return false;
    if (provider.name === 'grok') {
      const fence = await readAuthFile(userVol, GROK_REFRESH_FENCE_FILE, runner);
      const credential = parseGrokAuthFile(taskRaw);
      if (credential && fence === grokRefreshFingerprint(credential.refreshToken)) return false;
    }
    const taskToken = extractToken(source.extract, taskRaw);
    const userRaw = await readCredential(userVol);
    const userToken = userRaw ? extractToken(source.extract, userRaw) : null;
    const [taskMtime, userMtime] = await Promise.all([
      readVolumeFileMtimeMs(taskVol, source.relPath, runner),
      readVolumeFileMtimeMs(userVol, source.relPath, runner),
    ]);
    if (!shouldSyncAuthBack(taskToken, userToken, taskMtime, userMtime)) return false;

    await release.assertHeld();
    if (
      provider.name === 'codex' &&
      provider.authMode === 'subscription' &&
      !(await codexTerminalScopeAllows(db, userVol, 'publication', true))
    )
      throw new CodexLoginBusyError();
    const copied = await copyAuthFileBack(
      taskVol,
      userVol,
      source.relPath,
      runner,
      lockWaitMs,
      limits.maxAuthBytes,
      codex,
    );
    if (copied === 'refused') return false;
    if (copied) {
      log.info(
        { taskId, provider: provider.name, taskVol, userVol, relPath: source.relPath },
        'synced CLI-refreshed credential back to the user auth volume',
      );
    }
    if (!copied && outcome) outcome.retry = true;
    return copied;
  } catch (err) {
    if (err instanceof VolumeFileLimitError) {
      // Only a refusal of the task copy itself permits its disposal.
      const retained = err.volume === userVol;
      if (retained && outcome) outcome.retry = true;
      if (provider.name !== 'codex') {
        warnAuthCopyOnce(
          taskVol,
          'credential_size_limit',
          { taskId, provider: provider.name, volume: err.volume, retained },
          'Auth sync-back refused an oversized credential',
        );
        return false;
      }
      warnAuthCopyOnce(
        taskVol,
        'codex_auth_limit',
        { taskId, providerId: provider.id, volume: err.volume, retained },
        retained ? CODEX_LOGIN_REQUIRED : 'Codex auth sync-back exceeded size or depth limit',
      );
      return false;
    }
    if (err instanceof NonRegularVolumeFileError) {
      // Structural, not transient: report the leftover and allow terminal disposal.
      // Never cat a FIFO or follow a credential symlink, and never retry it forever.
      warnAuthCopyOnce(
        taskVol,
        'non_regular_credential_file',
        {
          taskId,
          providerId: provider.id,
          provider: provider.name,
          volume: err.volume,
          relPath: err.relPath,
          retained: false,
        },
        'auth sync-back refused; structural credential leftover eligible for cleanup',
      );
      return false;
    }
    if (outcome) {
      outcome.retry = true;
      if (err instanceof CodexLoginBusyError) outcome.busy = true;
    }
    if (lockWaitMs === 0 && err instanceof CodexLoginBusyError) return false;
    log.warn(
      { err, taskId, provider: provider.name, relPath: source.relPath },
      'auth sync-back failed; user volume left as-is',
    );
    return false;
  } finally {
    await release?.();
  }
}

/** Last-modified time of a file inside a named volume, in epoch ms, or null when the
 *  volume or file is absent. Helper failures throw so boot retains the copy.
 *  Feeds the last-writer-wins half of shouldSyncAuthBack. */
async function readVolumeFileMtimeMs(
  vol: string,
  relPath: string,
  runner: DockerRunner,
): Promise<number | null> {
  if (!(await runner.volumeExists(vol, { throwOnFailure: true }))) return null;
  const safeRel = relPath.replace(/["'`$]/g, '');
  const result = await runner.run({
    image: HELPER_IMAGE,
    entrypoint: '',
    user: 'root',
    cmd: [
      'sh',
      '-c',
      `stat -c %Y "/vol/${safeRel}" 2>/dev/null || { [ ! -e "/vol/${safeRel}" ] && exit ${VOLUME_FILE_ABSENT_EXIT}; exit 1; }`,
    ],
    mounts: [{ source: vol, target: '/vol', readOnly: true }],
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (result.exitCode === VOLUME_FILE_ABSENT_EXIT && !result.timedOut) return null;
  if (result.exitCode !== 0 || result.timedOut) throw new Error('auth mtime read helper failed');
  const secs = Number((result.stdout ?? '').trim());
  if (!(result.stdout ?? '').trim() || !Number.isFinite(secs))
    throw new Error('auth mtime read helper returned no timestamp');
  return secs * 1000;
}

/** Run a `volumeJson` source's own extractor over raw file bytes. Returns null when the
 *  file is not parseable JSON, so a half-written credential can never pass the guard. */
function extractToken(
  extract: (json: unknown) => { token: string | null },
  raw: string,
): string | null {
  try {
    return extract(JSON.parse(raw)).token;
  } catch {
    return null;
  }
}

/** Distinct exit code from the sync-back helper when the user volume turned out to be at
 *  least as new as the task copy, so nothing was written. Not a failure: it is the correct
 *  outcome when a re-login landed between the worker's mtime read and this copy. */
const SYNC_SKIPPED_NOT_NEWER_EXIT = 3;

/** Replace one file on the user volume with the task volume's copy, atomically.
 *  Writes a sibling temp and renames it, so a crash mid-copy can never leave a truncated
 *  credential where a working login used to be, and restores the sandbox uid the CLI
 *  needs to read it back.
 *
 *  Re-checks the mtime ordering here rather than trusting the caller's: the worker read
 *  those timestamps in an earlier container, and a re-login in that gap must not be
 *  clobbered. `-nt` decides it in the same container that performs the copy. */
async function copyAuthFileBack(
  taskVol: string,
  userVol: string,
  relPath: string,
  runner: DockerRunner,
  lockWaitMs: number,
  maxBytes = CODEX_AUTH_MAX_BYTES,
  codex?: CodexAuthLimits,
): Promise<boolean | 'refused'> {
  const safeRel = relPath.replace(/["'`$]/g, '');
  const temp = `/dst/${safeRel}.haive-tmp-${randomUUID()}`;
  // Fold hygiene into the existing copy helper. A killed helper cannot run its trap;
  // old temps are never credentials, and a failed sweep must not lose a rotated token.
  const parent = `/dst/${relPath.substring(0, relPath.lastIndexOf('/') + 1)}`;
  const prefix = `${relPath.split('/').at(-1)}.haive-tmp-*`;
  const script = [
    // Leave at least half the helper budget for validation and publication after the wait.
    codex
      ? lockCodexLoginForPublication(userVol, Math.min(lockWaitMs, HELPER_TIMEOUT_MS / 2))
      : 'set -e',
    `if [ -e "/dst/${safeRel}" ] && [ ! "/src/${safeRel}" -nt "/dst/${safeRel}" ]; then exit ${SYNC_SKIPPED_NOT_NEWER_EXIT}; fi`,
    `mkdir -p "$(dirname "/dst/${safeRel}")"`,
    `if ! find ${shellQuote(parent)} -maxdepth 1 -type f -name ${shellQuote(prefix)} -mmin +10 -delete; then echo AUTH_TEMP_SWEEP_FAILED >&2; fi`,
    // Every helper owns its temp, including its exit cleanup; a concurrent sync cannot
    // overwrite, rename or remove another helper's in-progress credential.
    `trap 'rm -f -- "${temp}"' EXIT`,
    `size=$(stat -c %s -- "/src/${safeRel}") || exit ${AUTH_STAT_FAILED}`,
    `[ "$size" -le ${maxBytes} ] || exit ${AUTH_TOO_LARGE}`,
    `cp -pP "/src/${safeRel}" "${temp}"`,
    ...(codex
      ? [`${codexPublicationCheck(true, codex)} "${temp}"`]
      : [
          `[ ! -L "${temp}" ] && [ -f "${temp}" ] || exit ${AUTH_STAT_FAILED}`,
          checkAuthSize(temp, maxBytes),
        ]),
    `chown 1000:1000 "${temp}"`,
    `chmod 600 "${temp}"`,
    `if [ -e "/dst/${safeRel}" ] && [ ! "${temp}" -nt "/dst/${safeRel}" ]; then exit ${SYNC_SKIPPED_NOT_NEWER_EXIT}; fi`,
    `mv "${temp}" "/dst/${safeRel}"`,
  ].join('; ');

  const result = await runner.run({
    image: HELPER_IMAGE,
    cmd: ['sh', '-c', script],
    mounts: [
      { source: taskVol, target: '/src', readOnly: true },
      { source: userVol, target: '/dst', readOnly: false },
    ],
    entrypoint: '',
    user: 'root',
    timeoutMs: HELPER_TIMEOUT_MS,
  });
  if (codex && !result.timedOut && result.exitCode === CODEX_LOGIN_BUSY)
    throw new CodexLoginBusyError();
  if (!codex && !result.timedOut && result.exitCode === AUTH_TOO_LARGE)
    throw new VolumeFileLimitError(taskVol);
  if (result.stderr.includes('AUTH_TEMP_SWEEP_FAILED')) {
    log.warn({ userVol, relPath }, 'auth sync-back temp sweep failed; credential carry continued');
  }
  if (
    codex &&
    !result.timedOut &&
    (result.exitCode === CODEX_ACCOUNT_CHANGED || result.exitCode === AUTH_TOO_LARGE)
  ) {
    warnAuthCopyOnce(
      taskVol,
      result.exitCode === CODEX_ACCOUNT_CHANGED ? 'codex_account_changed' : 'invalid login copy',
      { userVol },
      'Codex publication refused',
    );
    return 'refused';
  }
  if (codex && invalidPermanentLogin(result)) {
    warnAuthCopyOnce(
      taskVol,
      CODEX_INVALID_LOGIN,
      { userVol, exitCode: result.exitCode },
      CODEX_LOGIN_REQUIRED,
    );
    return false;
  }
  if (result.exitCode === SYNC_SKIPPED_NOT_NEWER_EXIT) {
    log.info(
      { taskVol, userVol, relPath },
      'auth sync-back skipped: user volume is not older than the task copy',
    );
    return false;
  }
  if (result.exitCode !== 0 || result.timedOut) {
    log.warn(
      { taskVol, userVol, relPath, exitCode: result.exitCode, reason: 'auth_sync_back_failed' },
      'auth sync-back helper exited non-zero',
    );
    return false;
  }
  return true;
}

/** Probe before taking the task row: the daemon may take 15s for each absent volume. */
export async function findTaskAuthVolumes(
  taskId: string,
  runner: DockerRunner = defaultDockerRunner,
): Promise<string[]> {
  const volumes: string[] = [];
  for (const meta of CLI_PROVIDER_LIST) {
    for (let idx = 0; idx < meta.authConfigPaths.length; idx += 1) {
      const taskVol = cliAuthTaskVolumeName(taskId, meta.name, idx);
      if (await runner.volumeExists(taskVol)) volumes.push(taskVol);
    }
  }
  return volumes;
}

export async function cleanupTaskAuthVolumes(
  taskId: string,
  runner: DockerRunner = defaultDockerRunner,
  volumes?: readonly string[],
  signal?: AbortSignal,
): Promise<{ removed: string[]; failed: { name: string; stderr: string }[] }> {
  const removed: string[] = [];
  const failed: { name: string; stderr: string }[] = [];
  for (const taskVol of volumes ?? (await findTaskAuthVolumes(taskId, runner))) {
    // `docker run --rm` cannot remove a container when the worker itself dies between
    // Docker's create and start phases. Those helpers remain in Created state, keep this
    // volume mounted, and make `docker volume rm --force` fail forever. Reap only STOPPED
    // users of this exact task volume before removing it; a running final step-summary is
    // deliberately spared and gets a second cleanup chance when it finishes.
    signal?.throwIfAborted();
    const containerCleanup = await runner.removeStoppedContainersUsingVolume?.(taskVol, signal);
    if (containerCleanup && !containerCleanup.ok) {
      log.warn(
        {
          taskVol,
          exitCode: containerCleanup.exitCode ?? null,
          reason: 'auth_helper_cleanup_failed',
        },
        'stopped auth helper container cleanup failed',
      );
    } else if (containerCleanup && containerCleanup.removed.length > 0) {
      log.info(
        { taskVol, containers: containerCleanup.removed.length },
        'removed stopped auth helper containers',
      );
    }
    signal?.throwIfAborted();
    const result = await runner.volumeRemove(taskVol);
    if (result.ok) {
      warnedAuthCopies.delete(taskVol);
      removed.push(taskVol);
    } else {
      failed.push({ name: taskVol, stderr: result.stderr });
      log.warn(
        { taskVol, exitCode: result.exitCode ?? null, reason: 'auth_volume_remove_failed' },
        'task auth volume remove failed',
      );
    }
  }
  return { removed, failed };
}
