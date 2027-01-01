import { safeProcessor } from './safe-processor.js';
import { Queue, Worker, type Job } from 'bullmq';
import { and, eq, inArray, isNull, isNotNull } from 'drizzle-orm';
import {
  CONFIG_KEYS,
  ConfigUnavailableError,
  QUEUE_NAMES,
  TASK_JOB_NAMES,
  configService,
  lockLoginSet,
  logger,
  secretsService,
  parseAllowanceWatchMode,
  hasUsageWindow,
  type AuthMode,
  type CliProviderName,
} from '@haive/shared';
import { cliAuthScope } from '@haive/shared/cli-auth-state';
import { schema, tryCliAuthLock, type CliAuthLock, type Database } from '@haive/database';
import { getDb } from '../db.js';
import { resolveProbeFetch } from '../cli-adapters/probe-fetch.js';
import { getBullRedis } from '../redis.js';
import {
  ClaudeOauthError,
  claudeTokenNeedsRefresh,
  isClaudeRefreshRejected,
  refreshClaudeToken,
} from '@haive/shared/claude-oauth';
import { USAGE_PROVIDERS, type ProviderUsageConfig } from '../usage-window/fetchers/index.js';
import { zaiUsageTarget } from '../usage-window/fetchers/zai.js';
import {
  refusalResetAt,
  allowanceVerdict,
  serverErrorVerdict,
} from '../usage-window/allowance-watch.js';
import { readAuthVolumeFile, readProviderSecretToken } from '../usage-window/token-source.js';
import {
  convergeSetCopies,
  pickGrantHolder,
  rotateGrantCopies,
  type GrantHolder,
} from '../usage-window/usage-grant-set.js';
import { logAuditEvent } from '../audit.js';
import { harvestInTaskCredentials } from '../usage-window/credential-harvest.js';
import { refreshExpiringCliCredentials } from '../usage-window/credential-refresh.js';
import { authDenialSeverity, nextAuthStrike } from '../usage-window/types.js';
import type { UsageFetchContext, UsageFetchOutcome } from '../usage-window/types.js';
import { getTaskQueue, REDRIVE_RETRY_DELAYS_MS, retrying } from './task-queue.js';
import {
  holdsNewWork,
  MaintenanceStateUnreadable,
  NewWorkHeld,
  readMaintenanceState,
  RevivalBusy,
} from './_revive-check.js';
import { autoResumeFailedStep } from './_step-reset.js';
import { pruneJobSchedulers } from './job-scheduler-prune.js';
import { latestOutageInvocation } from './_outage-invocation.js';
import { rateLimitRefusalFromMessage, type RateLimitRefusal } from './cli-exec/failure-class.js';

/** Max consecutive auto-resumes the poller performs before falling back to notify-only
 *  (anti-thrash). Reset to 0 on any manual action or the next successful step progress. */
const ALLOWANCE_AUTO_RESUME_CAP = 3;

const log = logger.child({ module: 'usage-poll' });

const AUTO_RESUME_HELD =
  'provider recovered; auto-resume held while the system drains or is in maintenance';

// Gentle by design: a 5-hour/weekly window barely moves minute-to-minute, and the
// claude endpoint 429s aggressive callers. ~5 min base + jitter, with per-provider
// exponential backoff on any 429.
const POLL_BASE_INTERVAL_MS = 5 * 60 * 1000;
const POLL_JOB_ID = 'usage-poll-tick-repeatable';
const POLL_JOB_NAME = 'usage-poll-tick';
const FETCH_CONCURRENCY = 4;
const BACKOFF_BASE_MS = 10 * 60 * 1000; // first 429 -> skip ~2 ticks
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;

/** 429 backoff per gate key (the login-set scope for Claude, else the provider id), kept in-process (the poll worker is a singleton). */
const backoff = new Map<string, { until: number; strikes: number }>();

// Extra cushion over a vendor's documented minimum so clock drift / vendor-side
// rounding can't push a call under the limit and trigger a permanent 429.
const POLL_LEEWAY_MS = 10 * 1000;
// Minimum time between actual vendor calls per provider. The repeatable 5-min tick
// always clears this; the extra step-finish-triggered ticks (enqueueUsagePollTick) are
// throttled to it so a burst of finishing steps can't hammer a rate-limited endpoint.
// Claude 429s permanently below ~180s; others are undocumented -> a gentle default.
const MIN_POLL_INTERVAL_MS: Partial<Record<CliProviderName, number>> = {
  'claude-code': 180 * 1000 + POLL_LEEWAY_MS,
};
const DEFAULT_MIN_POLL_INTERVAL_MS = 60 * 1000 + POLL_LEEWAY_MS;

/** Per-gate-key time of the last actual vendor call (in-process; the poll worker is a
 *  singleton). Drives the min-interval throttle; cleared on restart, where a fresh boot
 *  poll is fine. */
const lastPollAt = new Map<string, number>();

// Warn once per failing refresh token until recovery or a credential replacement.
const refreshFailureToken = new Map<string, string>();

/** Providers whose stored usage refresh token the token endpoint has rejected with
 *  invalid_grant — revoked, or (common when one account is registered as several
 *  providers sharing the OAuth client) superseded when a sibling refreshed. Keyed by
 *  gate key (the login-set scope) -> the exact dead refresh token, so the gate self-clears the instant a
 *  reconnect rotates the stored token. Without it every tick re-fires a doomed refresh
 *  (400) then a fetch (401). In-process (singleton worker); cleared on restart, where
 *  one re-discovery is fine. */
const deadUsageRefreshToken = new Map<string, string>();

/** Providers whose current usage token the vendor's usage endpoint itself rejected
 *  (401/403) — a revoked API key, an expired non-refreshable token, or an
 *  insufficient-scope grant. This is the no-refresh sibling of deadUsageRefreshToken:
 *  it catches the providers that have no OAuth refresh step at all (codex/zai/gemini),
 *  plus any token a refresh renewed that the usage endpoint still denies. Keyed by
 *  gate key -> the exact denied token, so a reconnect/edit that rotates the token
 *  (or a healthy refresh minting a new access token) lifts the gate on its own. Stops
 *  the poller re-hitting a guaranteed deny every tick once needs_reconnect is recorded.
 *  In-process; cleared on restart, where one re-probe is fine. */
const deadUsageFetchToken = new Map<string, string>();

/** Consecutive auth-denial (401/403) strikes per gate key. Escalation to needs_reconnect /
 *  hidden error waits for AUTH_STRIKE_THRESHOLD denials in a row, so a transient 403
 *  (codex/Cloudflare, gemini/Google) or a just-expired volumeJson token no longer nags on the
 *  first hit. Reset on any ok, 429, or other non-auth response. In-process (singleton worker);
 *  cleared on restart, where recounting from 0 is fine. */
const authStrikes = new Map<string, number>();
const AUTH_STRIKE_THRESHOLD = 3;

let queueSingleton: Queue | null = null;
function getUsagePollQueue(): Queue {
  if (!queueSingleton) {
    queueSingleton = new Queue(QUEUE_NAMES.USAGE_POLL, { connection: getBullRedis() });
  }
  return queueSingleton;
}

/** Idempotent: upsertJobScheduler keys on POLL_JOB_ID, so a restart UPDATES the one
 *  scheduler rather than adding a duplicate. A fixed interval (no jitter) keeps it stable.
 *  pruneJobSchedulers (job-scheduler-prune.ts) removes any legacy repeatable left from before. */
export async function scheduleUsagePollTick(): Promise<void> {
  const queue = getUsagePollQueue();
  await queue.upsertJobScheduler(
    POLL_JOB_ID,
    { every: POLL_BASE_INTERVAL_MS },
    { name: POLL_JOB_NAME, opts: { removeOnComplete: true, removeOnFail: 10 } },
  );
  await pruneJobSchedulers(queue, [POLL_JOB_ID]);
}

/** Enqueue a one-off poll tick (e.g. right after an LLM step finishes) so the header
 *  usage meters + the per-step stamp refresh promptly instead of only on the 5-min
 *  repeatable. The per-provider min-interval throttle in pollProvider keeps it gentle —
 *  a vendor is never called more often than its rate limit allows. */
export async function enqueueUsagePollTick(opts?: { delayMs?: number }): Promise<void> {
  const delay = opts?.delayMs && opts.delayMs > 0 ? { delay: Math.floor(opts.delayMs) } : {};
  await getUsagePollQueue().add(
    POLL_JOB_NAME,
    {},
    { removeOnComplete: true, removeOnFail: 10, ...delay },
  );
}

interface ProviderRow {
  id: string;
  userId: string;
  name: CliProviderName;
  cliVersion: string | null;
  /** Part of the auth-volume identity (resolveCliAuthUserVolumeName). NOTE: the query below
   *  casts its result to this type, so tsc cannot catch a field that is declared here but not
   *  SELECTed — it would simply arrive undefined and silently resolve the wrong volume. Add
   *  the column and the field together. */
  authMode: AuthMode;
  isolateAuth: boolean;
  envVars: Record<string, string> | null;
  cliArgs: string[] | null;
}

/** Usage grant of a login set: the holder's copy, refreshed when its access token is near
 *  expiry. One refresh serves every identical copy. Returns null when the set is not connected,
 *  the grant is unusable or dead, or authentication is busy. Ordinary reads need no lock. A
 *  refresh re-picks the holder under the shared auth lock so it cannot spend a refresh token
 *  replaced or removed since the initial read. */
async function resolveSetGrant(
  db: Database,
  rep: ProviderRow,
  key: string,
): Promise<GrantHolder | null> {
  // Known-dead refresh token: skip both the guaranteed-400 refresh and the doomed 401 fetch a
  // stale access token would draw. A reconnect writes a new refresh token, which no longer
  // matches this entry, so the gate lifts on its own. No fallback to another member's copy.
  const pick = async (): Promise<GrantHolder | null> => {
    const holder = await pickGrantHolder(db, rep);
    if (!holder) return null;
    const dead =
      holder.grant.refreshToken && deadUsageRefreshToken.get(key) === holder.grant.refreshToken;
    return dead ? null : holder;
  };

  const current = await pick();
  if (!current) return null;
  if (refreshFailureToken.get(key) !== current.grant.refreshToken) refreshFailureToken.delete(key);
  if (!current.grant.refreshToken || !claudeTokenNeedsRefresh(current.grant.expiresAt)) {
    return current;
  }

  const release = await tryCliAuthLock(db, key);
  if (!release) {
    log.debug({ providerId: rep.id }, 'usage OAuth refresh skipped: authentication is busy');
    return null;
  }
  try {
    const holder = await pick();
    if (!holder) return null;

    if (holder.grant.refreshToken && claudeTokenNeedsRefresh(holder.grant.expiresAt)) {
      try {
        // Load everything needed to encrypt before the vendor spends its single-use token.
        const masterKek = await secretsService.getMasterKek();
        lastPollAt.set(key, Date.now());
        const fresh = await refreshClaudeToken(holder.grant.refreshToken);
        const rotated = await rotateGrantCopies(db, rep, holder, fresh, masterKek);
        refreshFailureToken.delete(key);
        deadUsageRefreshToken.delete(key); // recovered (or was never dead)
        return rotated;
      } catch (err) {
        if (isClaudeRefreshRejected(err)) {
          // Permanently rejected (revoked, or superseded by another login that shares the
          // account). Retrying only re-fires the 400/401 pair each tick. Mark it dead to stop
          // the churn, and record ONE needs_reconnect snapshot so the UI can prompt a re-auth
          // instead of the chip silently vanishing.
          log.warn(
            { providerId: rep.id },
            'usage OAuth refresh rejected (invalid_grant); marking needs_reconnect, polling paused until re-auth',
          );
          const written = await writeSetSnapshot(
            db,
            rep,
            holder,
            {
              ok: false,
              error:
                'Usage tracking token expired — reconnect this provider to restore its meters.',
              reconnect: true,
            },
            release,
          ).catch(() => false);
          // A skipped/failed write must retry next tick so the reconnect prompt is not lost.
          if (written) deadUsageRefreshToken.set(key, holder.grant.refreshToken);
          return null;
        }
        // Any refresh failure stops this poll. Keep the stored grant for the next tick,
        // but never use an access token we already decided needs refreshing.
        if (refreshFailureToken.get(key) !== holder.grant.refreshToken) {
          // OAuth errors retain only status and an allowlisted code; an arbitrary network
          // error may include request credentials and must not be attached.
          log.warn(
            { providerId: rep.id, ...(err instanceof ClaudeOauthError ? { err } : {}) },
            'claude usage token refresh failed; skipping poll',
          );
          refreshFailureToken.set(key, holder.grant.refreshToken);
        }
        return null;
      }
    }
    return holder;
  } finally {
    await release();
  }
}

async function resolveToken(
  db: Database,
  provider: ProviderRow,
  cfg: ProviderUsageConfig,
): Promise<{ token: string; accountId?: string | null } | null> {
  if (cfg.token.kind === 'secret') {
    const token = await readProviderSecretToken(db, provider.id, cfg.token.secretName);
    return token ? { token } : null;
  }
  // A login set's usage grant is resolved by resolveSetGrant, never per row.
  if (cfg.token.kind === 'oauthRefresh') return null;
  const raw = await readAuthVolumeFile(
    {
      userId: provider.userId,
      providerId: provider.id,
      providerName: provider.name,
      authMode: provider.authMode,
      isolateAuth: provider.isolateAuth,
    },
    cfg.token.authPathIdx,
    cfg.token.relPath,
  );
  if (!raw) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const { token, accountId } = cfg.token.extract(json);
  return token ? { token, accountId } : null;
}

// Siblings sharing one volume finish their unlocked fetches together. Give their
// short writes separate turns so they do not drop one another's first snapshot.
const snapshotWrites = new Map<string, Promise<boolean>>();

async function writeSnapshotIfCurrent(
  db: Database,
  provider: ProviderRow,
  expected: { token: string; accountId?: string | null },
  outcome: Parameters<typeof upsertSnapshot>[2],
): Promise<boolean> {
  const scope = cliAuthScope(provider);
  const prior = snapshotWrites.get(scope);
  const writing = (async () => {
    await prior?.catch(() => {});
    return writeSnapshotUnderLock(db, provider, expected, outcome);
  })();
  snapshotWrites.set(scope, writing);
  try {
    return await writing;
  } finally {
    if (snapshotWrites.get(scope) === writing) snapshotWrites.delete(scope);
  }
}

/** A fetch is intentionally unlocked. Re-read both scope and credential in the
 * short write turn: Disconnect deletes its secret and snapshot in this same scope,
 * and a reconnect must not inherit a response fetched for its previous token. */
async function writeSnapshotUnderLock(
  db: Database,
  provider: ProviderRow,
  expected: { token: string; accountId?: string | null },
  outcome: Parameters<typeof upsertSnapshot>[2],
): Promise<boolean> {
  const release = await tryCliAuthLock(db, cliAuthScope(provider));
  if (!release) return false;
  try {
    const current = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider.id),
    });
    if (!current || cliAuthScope(current) !== cliAuthScope(provider)) return false;
    const cfg = USAGE_PROVIDERS[current.name];
    if (!cfg) return false;
    const creds = await resolveToken(db, current, cfg);
    if (
      !creds ||
      creds.token !== expected.token ||
      (creds.accountId ?? null) !== (expected.accountId ?? null)
    )
      return false;
    await release.assertHeld();
    await upsertSnapshot(db, current, outcome);
    return true;
  } finally {
    await release();
  }
}

/** Snapshot write turn of a login set, under the set's advisory lock (`held`, or tried once:
 *  busy returns false so the tick retries). The fetch is unlocked, so the holder must still hold
 *  the exact copy it used. A live fetch converges every differing copy of the set onto the
 *  holder's; the snapshot then reaches every member holding that copy, all stamped alike.
 *  Lock order: advisory lock (scope), then the transaction's first lock lockLoginSet (provider
 *  rows, id order), then secret and snapshot writes. */
async function writeSetSnapshot(
  db: Database,
  rep: ProviderRow,
  holder: GrantHolder,
  outcome: Parameters<typeof upsertSnapshot>[2],
  held?: CliAuthLock,
): Promise<boolean> {
  const scope = cliAuthScope(rep);
  const release = held ?? (await tryCliAuthLock(db, scope));
  if (!release) return false;
  try {
    const result = await db.transaction(async (tx) => {
      await release.assertHeld();
      const memberIds = (await lockLoginSet(tx, rep)).map((m) => m.id);
      const current = await tx.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, rep.id),
      });
      if (!memberIds.includes(rep.id) || !current || cliAuthScope(current) !== scope) return null;
      const copies = await convergeSetCopies(tx, rep, holder, memberIds, outcome.ok);
      if (!copies) return null;
      const now = new Date();
      for (const id of copies.copyIds) await upsertSnapshot(tx, { ...rep, id }, outcome, now);
      await release.assertHeld();
      return copies.events;
    });
    if (!result) return false;
    result.forEach(logAuditEvent);
    return true;
  } finally {
    if (!held) await release();
  }
}

async function upsertSnapshot(
  db: Pick<Database, 'insert'>,
  provider: Pick<ProviderRow, 'id' | 'userId' | 'name'>,
  outcome:
    Extract<UsageFetchOutcome, { ok: true }> | { ok: false; error: string; reconnect?: boolean },
  now = new Date(),
): Promise<void> {
  const iso = (s: string | null | undefined): Date | null => (s ? new Date(s) : null);
  if (outcome.ok) {
    const w = outcome.windows;
    const values = {
      providerId: provider.id,
      userId: provider.userId,
      providerName: provider.name,
      fiveHourPct: w.fiveHour?.usedPct ?? null,
      fiveHourResetAt: iso(w.fiveHour?.resetsAt),
      sevenDayPct: w.sevenDay?.usedPct ?? null,
      sevenDayResetAt: iso(w.sevenDay?.resetsAt),
      dailyPct: w.daily?.usedPct ?? null,
      dailyResetAt: iso(w.daily?.resetsAt),
      status: 'ok',
      errorMessage: null,
      fetchedAt: now,
      updatedAt: now,
    };
    await db
      .insert(schema.usageWindowSnapshots)
      .values(values)
      .onConflictDoUpdate({ target: schema.usageWindowSnapshots.providerId, set: values });
    return;
  }
  // Non-429 error: record status + message, but PRESERVE any prior window values
  // (a transient failure shouldn't drop a good reading; the API treats status='error'
  // as hidden until the next ok tick). 'needs_reconnect' is the actionable subclass —
  // the token is dead and only a re-auth fixes it, so the chip prompts a reconnect
  // rather than hiding.
  const msg = outcome.error.slice(0, 240);
  const status = outcome.reconnect ? 'needs_reconnect' : 'error';
  await db
    .insert(schema.usageWindowSnapshots)
    .values({
      providerId: provider.id,
      userId: provider.userId,
      providerName: provider.name,
      status,
      errorMessage: msg,
      fetchedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.usageWindowSnapshots.providerId,
      set: { status, errorMessage: msg, fetchedAt: now, updatedAt: now },
    });
}

async function pollProvider(db: Database, provider: ProviderRow): Promise<void> {
  const cfg = USAGE_PROVIDERS[provider.name];
  if (!cfg) return; // provider has no readable window

  // The Claude usage grant belongs to the login set, so its gates are keyed by the set's scope.
  const oauth = cfg.token.kind === 'oauthRefresh';
  const key = oauth ? cliAuthScope(provider) : provider.id;

  const bo = backoff.get(key);
  if (bo && Date.now() < bo.until) return; // still backing off after a 429

  // Min-interval throttle: never call a vendor more often than its rate limit allows.
  // The 5-min repeatable tick always clears this; step-finish-triggered ticks may not.
  const minInterval = MIN_POLL_INTERVAL_MS[provider.name] ?? DEFAULT_MIN_POLL_INTERVAL_MS;
  if (Date.now() - (lastPollAt.get(key) ?? 0) < minInterval) return;

  let creds: { token: string; accountId?: string | null };
  let write: (outcome: Parameters<typeof upsertSnapshot>[2]) => Promise<boolean>;
  if (oauth) {
    const holder = await resolveSetGrant(db, provider, key);
    if (!holder) return; // not connected / unusable or dead grant -> skip silently
    creds = { token: holder.grant.accessToken };
    write = (outcome) => writeSetSnapshot(db, provider, holder, outcome);
  } else {
    const resolved = await resolveToken(db, provider, cfg);
    if (!resolved) return; // not logged in / no token -> skip silently (no error row)
    creds = resolved;
    write = (outcome) => writeSnapshotIfCurrent(db, provider, resolved, outcome);
  }

  // Already-denied token: the usage endpoint rejected this exact token (401/403) on a
  // prior tick and it won't change until a re-auth. Skip the call entirely — the
  // needs_reconnect status is already recorded. Keyed on the token, so a reconnect that
  // rotates it lifts the gate on the next tick.
  if (deadUsageFetchToken.get(key) === creds.token) return;

  lastPollAt.set(key, Date.now()); // record the actual vendor-call time

  let baseUrl = provider.envVars?.ANTHROPIC_BASE_URL ?? null;
  // zai's usage is asked where its key goes (T941); the other fetchers use their vendor's own host.
  if (provider.name === 'zai') {
    const target = zaiUsageTarget(provider.envVars);
    if (!target) {
      log.warn(
        { providerId: provider.id, provider: provider.name },
        'usage poll skipped: no endpoint variable names a host this key may be sent to',
      );
      return;
    }
    baseUrl = target.baseUrl;
  }
  const ctx: UsageFetchContext = {
    fetchImpl: await resolveProbeFetch(db, provider.userId, baseUrl),
    providerName: provider.name,
    cliVersion: provider.cliVersion,
    baseUrl,
    accountId: creds.accountId ?? null,
  };
  const outcome = await cfg.fetch(creds.token, ctx);

  if (!outcome.ok && outcome.rateLimited) {
    authStrikes.delete(key); // 429 is a non-auth response → reset the auth-denial streak
    const strikes = (bo?.strikes ?? 0) + 1;
    const until = Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (strikes - 1));
    backoff.set(key, { until, strikes });
    log.warn(
      { providerId: provider.id, provider: provider.name, strikes },
      'usage endpoint 429; backing off',
    );
    return;
  }

  if (!outcome.ok && outcome.authExpired) {
    // A single 401/403 is often transient (Cloudflare/Google WAF) or a just-expired cached
    // token the CLI refreshes itself, so hold the prior snapshot and only escalate once
    // AUTH_STRIKE_THRESHOLD denials land in a row. Below the threshold we neither gate the
    // token nor write an error row, so a good prior reading stays visible.
    const { strikes, action } = nextAuthStrike(authStrikes.get(key) ?? 0, AUTH_STRIKE_THRESHOLD);
    authStrikes.set(key, strikes);
    if (action === 'hold') {
      log.debug(
        { providerId: provider.id, provider: provider.name, strikes },
        'usage auth denial below strike threshold; holding prior snapshot',
      );
      return;
    }
    // Escalate: gate this token so we stop re-polling a guaranteed deny (the gate lifts on its
    // own when a reconnect / CLI refresh rotates the token), clear any 429 backoff, reset the
    // streak. A self-healing provider (codex/gemini) records a hidden `error` instead of the
    // actionable needs_reconnect nag — UNLESS the token it rejected had not expired yet, which
    // means the vendor revoked it and no amount of waiting for the CLI to refresh will help.
    backoff.delete(key);
    authStrikes.delete(key);
    const reconnectable =
      authDenialSeverity({
        reconnectable: cfg.reconnectable !== false,
        token: creds.token,
        now: Date.now(),
      }) === 'reconnect';
    log.warn(
      { providerId: provider.id, provider: provider.name, error: outcome.error, reconnectable },
      'usage endpoint rejected the token past the strike threshold; pausing polls until it rotates',
    );
    const written = await write({
      ok: false,
      // "rejected", not "expired": this branch now also covers a token the vendor revoked
      // while it was still within its own lifetime, and a diagnostic column that names the
      // wrong cause sends the next person debugging this in the wrong direction.
      error: reconnectable
        ? 'Usage tracking token was rejected — reconnect this provider to restore its meters.'
        : 'Usage tracking temporarily unavailable.',
      reconnect: reconnectable,
    });
    // Contention must not permanently suppress a denial whose snapshot was skipped.
    if (written) deadUsageFetchToken.set(key, creds.token);
    else authStrikes.set(key, strikes);
    return;
  }

  authStrikes.delete(key); // any non-auth response resets the auth-denial streak
  backoff.delete(key); // any non-429 response clears the 429 backoff
  if (outcome.ok) deadUsageFetchToken.delete(key); // recovered / token rotated
  await write(outcome);
}

export async function runUsagePollTick(db: Database): Promise<void> {
  try {
    if (!(await configService.getBoolean(CONFIG_KEYS.USAGE_WINDOW_ENABLED, true))) return;
  } catch (err) {
    if (!(err instanceof ConfigUnavailableError)) throw err;
    log.warn({ err }, 'usage poll tick skipped: the config store is unavailable');
    return;
  }

  const providers = (await db.query.cliProviders.findMany({
    where: eq(schema.cliProviders.enabled, true),
    columns: {
      id: true,
      userId: true,
      name: true,
      cliVersion: true,
      authMode: true,
      isolateAuth: true,
      envVars: true,
      cliArgs: true,
    },
  })) as ProviderRow[];
  // Providers of one Claude login set share one usage grant: poll the set once, through its
  // enabled member with the smallest id.
  const targets: ProviderRow[] = [];
  const setReps = new Map<string, ProviderRow>();
  for (const p of providers) {
    if (!hasUsageWindow(p.name, p.authMode, p.envVars, p.cliArgs)) continue;
    if (USAGE_PROVIDERS[p.name]?.token.kind !== 'oauthRefresh') {
      targets.push(p);
      continue;
    }
    const scope = cliAuthScope(p);
    const rep = setReps.get(scope);
    if (!rep || p.id < rep.id) setReps.set(scope, p);
  }
  targets.push(...setReps.values());

  if (targets.length > 0) {
    for (let i = 0; i < targets.length; i += FETCH_CONCURRENCY) {
      const batch = targets.slice(i, i + FETCH_CONCURRENCY);
      await Promise.allSettled(batch.map((p) => pollProvider(db, p)));
    }
    log.debug({ count: targets.length }, 'usage poll tick complete');
  }

  // Provider-outage watch: after refreshing snapshots, resolve any task that failed on a
  // provider outage whose provider has since recovered. Runs even when no provider is
  // currently pollable, so a task can still resolve off an existing snapshot / passed reset.
  await checkProviderRecovery(db);
}

const ALLOWANCE_WAITING_NOTE =
  'Haive cannot tell when the limit that refused this request lifts: no usage reading taken ' +
  'after the refusal shows it, and no reset time is known. Retry the step once you know it has lifted.';

/** What the awaited provider's refusal of the failed step said about the limit that refused it. */
async function refusalOfFailedStep(
  db: Database,
  task: { id: string; currentStepId: string | null; currentRound: number | null },
  providerId: string,
): Promise<RateLimitRefusal & { refusedAt: Date | null }> {
  const [step] = task.currentStepId
    ? await db
        .select({ id: schema.taskSteps.id })
        .from(schema.taskSteps)
        .where(
          and(
            eq(schema.taskSteps.taskId, task.id),
            eq(schema.taskSteps.stepId, task.currentStepId),
            eq(schema.taskSteps.round, task.currentRound ?? 0),
          ),
        )
        .limit(1)
    : [];
  const outage = step ? await latestOutageInvocation(db, step.id, providerId) : null;
  return {
    ...rateLimitRefusalFromMessage(outage?.errorMessage),
    refusedAt: outage?.endedAt ?? null,
  };
}

/** Records, once per arm, that the watch cannot judge this refusal. The watch stays armed. */
async function noteAllowanceWaiting(
  db: Database,
  taskId: string,
  payload: { providerId: string; limit: string | null; since: string },
): Promise<void> {
  const earlier = await db
    .select({ payload: schema.taskEvents.payload })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, 'task.allowance_waiting'),
      ),
    );
  if (earlier.some((e) => (e.payload as { since?: unknown } | null)?.since === payload.since)) {
    return;
  }
  await db.insert(schema.taskEvents).values({
    taskId,
    taskStepId: null,
    eventType: 'task.allowance_waiting',
    payload: { ...payload, note: ALLOWANCE_WAITING_NOTE },
  });
  log.info({ taskId, ...payload }, 'allowance watch cannot judge the refused limit; waiting');
}

/** Detect half of the provider-outage watch. For every task the arm path parked
 *  (status='failed', awaiting_allowance_provider_id set, not yet resolved), decide whether the
 *  provider is back and, if so, either AUTO-resume the task or stamp allowance_replenished_at
 *  (the signal the web notifier diffs) + append a task_events row.
 *
 *  What "back" means depends on why the watch armed. rate_limit: the reset of the limit that
 *  refused has passed (authoritative), OR a reading taken after the refusal shows the limit it
 *  named and max consumed % fell below RECOVERED_PCT (early recovery). Otherwise the watch stays
 *  armed, and says so once when such a reading cannot show the limit and no reset is known.
 *  server_error: the cool-off elapsed and, for a usage-readable CLI, a post-failure OK snapshot
 *  proves the vendor answers again — see serverErrorVerdict.
 *
 *  Reads only stored snapshots, so it ignores the per-provider 429 backoff. Skipped entirely in
 *  watch mode 'off': armed rows simply stop resolving, and resume resolving if the mode is
 *  turned back on. */
export async function checkProviderRecovery(db: Database): Promise<void> {
  let watchMode: ReturnType<typeof parseAllowanceWatchMode>;
  try {
    watchMode = parseAllowanceWatchMode(await configService.get(CONFIG_KEYS.ALLOWANCE_WATCH_MODE));
  } catch (err) {
    if (!(err instanceof ConfigUnavailableError)) throw err;
    log.warn({ err }, 'provider recovery check skipped: the config store is unavailable');
    return;
  }
  if (watchMode === 'off') return;

  const armed = await db
    .select({
      id: schema.tasks.id,
      userId: schema.tasks.userId,
      providerId: schema.tasks.awaitingAllowanceProviderId,
      // NULL on rows armed before the reason column existed — those are all rate limits.
      reason: schema.tasks.awaitingProviderReason,
      since: schema.tasks.awaitingProviderSince,
      resetAt: schema.tasks.allowanceResetAt,
      currentStepId: schema.tasks.currentStepId,
      currentRound: schema.tasks.currentRound,
      autoResumeCount: schema.tasks.allowanceAutoResumeCount,
      providerName: schema.cliProviders.name,
      providerAuthMode: schema.cliProviders.authMode,
      providerEnvVars: schema.cliProviders.envVars,
      providerCliArgs: schema.cliProviders.cliArgs,
    })
    .from(schema.tasks)
    .leftJoin(
      schema.cliProviders,
      eq(schema.tasks.awaitingAllowanceProviderId, schema.cliProviders.id),
    )
    .where(
      and(
        isNotNull(schema.tasks.awaitingAllowanceProviderId),
        isNull(schema.tasks.allowanceReplenishedAt),
        isNull(schema.tasks.deadAt),
        eq(schema.tasks.status, 'failed'),
      ),
    );
  if (armed.length === 0) return;

  // One snapshot read per distinct provider (several tasks can await the same one).
  const providerIds = [...new Set(armed.map((a) => a.providerId).filter((p): p is string => !!p))];
  const snaps = await db
    .select({
      providerId: schema.usageWindowSnapshots.providerId,
      status: schema.usageWindowSnapshots.status,
      fetchedAt: schema.usageWindowSnapshots.fetchedAt,
      fiveHourPct: schema.usageWindowSnapshots.fiveHourPct,
      fiveHourResetAt: schema.usageWindowSnapshots.fiveHourResetAt,
      sevenDayPct: schema.usageWindowSnapshots.sevenDayPct,
      sevenDayResetAt: schema.usageWindowSnapshots.sevenDayResetAt,
      dailyPct: schema.usageWindowSnapshots.dailyPct,
      dailyResetAt: schema.usageWindowSnapshots.dailyResetAt,
    })
    .from(schema.usageWindowSnapshots)
    .where(inArray(schema.usageWindowSnapshots.providerId, providerIds));
  const snapById = new Map(snaps.map((s) => [s.providerId, s]));

  const now = Date.now();
  for (const task of armed) {
    try {
      if (!task.providerId) continue;
      const snap = snapById.get(task.providerId);
      let via: string;

      if (task.reason === 'server_error') {
        const verdict = serverErrorVerdict({
          since: task.since,
          now,
          snapshot: snap ? { status: snap.status, fetchedAt: snap.fetchedAt } : null,
          hasUsageWindow: hasUsageWindow(
            task.providerName,
            task.providerAuthMode,
            task.providerEnvVars,
            task.providerCliArgs,
          ),
        });
        if (!verdict.back) {
          if (verdict.giveUp) {
            // The provider never came back within the watch window. Drop the watch instead of
            // notifying arbitrarily late; the task keeps its failed state and outage errorHint.
            await db
              .update(schema.tasks)
              .set({
                awaitingAllowanceProviderId: null,
                awaitingProviderReason: null,
                awaitingProviderSince: null,
                allowanceResetAt: null,
                updatedAt: new Date(),
              })
              .where(eq(schema.tasks.id, task.id));
            log.info(
              { taskId: task.id, providerId: task.providerId },
              'provider server error never cleared; abandoning watch',
            );
          }
          continue;
        }
        via = verdict.via;
      } else {
        // Rate-limit verdicts retain captured resets across auth changes; they do not
        // infer probe capability from a provider name or use the server-error cool-off.
        // Backfill the reset if the arm path couldn't capture it (no snapshot yet) but the
        // window is now visible — so a later tick can fire on the authoritative reset.
        const refusal = await refusalOfFailedStep(db, task, task.providerId);
        // Evidence counts from the refusal; `task.since` (the arm) stays the watch's identity.
        const since = refusal.refusedAt ?? task.since;
        const resetAt =
          task.resetAt ?? refusalResetAt({ refusal, reading: snap ?? null, since, now });

        const verdict = allowanceVerdict({
          resetAt,
          windows: snap ?? null,
          snapshotOk: snap?.status === 'ok',
          since,
          limit: refusal.limit,
          now,
        });

        if (!verdict.back) {
          if (verdict.unjudgeable && task.since) {
            await noteAllowanceWaiting(db, task.id, {
              providerId: task.providerId,
              limit: refusal.limit,
              since: task.since.toISOString(),
            });
          }
          // Not back yet. Persist a freshly-backfilled reset so the next tick can fire on it.
          if (resetAt && resetAt !== task.resetAt) {
            await db
              .update(schema.tasks)
              .set({ allowanceResetAt: resetAt, updatedAt: new Date() })
              .where(eq(schema.tasks.id, task.id));
          }
          continue;
        }
        via = verdict.via;
      }

      // Provider is back. In 'auto' mode, under the anti-thrash cap, and with a step still to
      // resume, re-run it (resume semantics — completed loop passes preserved) instead of only
      // notifying. A concurrent manual resume makes autoResumeFailedStep a no-op.
      if (
        watchMode === 'auto' &&
        task.currentStepId &&
        task.autoResumeCount < ALLOWANCE_AUTO_RESUME_CAP
      ) {
        // Past the config cache: the api that sets the state is another process.
        const state = await readMaintenanceState(task.id);
        if (holdsNewWork(state)) {
          if (state === 'unreadable') {
            log.warn(
              { taskId: task.id, providerId: task.providerId, state },
              'provider recovered; auto-resume held: the maintenance state cannot be read',
            );
          } else {
            log.info({ taskId: task.id, providerId: task.providerId, state }, AUTO_RESUME_HELD);
          }
          continue;
        }
        let resumed: Awaited<ReturnType<typeof autoResumeFailedStep>>;
        try {
          resumed = await autoResumeFailedStep(db, {
            taskId: task.id,
            stepId: task.currentStepId,
            round: task.currentRound ?? 0,
            providerId: task.providerId,
            via,
            watchSince: task.since ?? null,
          });
        } catch (err) {
          // One task's failed resume must not hold the armed tasks after it back until the next tick.
          if (err instanceof NewWorkHeld) {
            log.info(
              { taskId: task.id, providerId: task.providerId, state: err.state },
              AUTO_RESUME_HELD,
            );
          } else if (err instanceof RevivalBusy) {
            log.warn(
              { taskId: task.id, providerId: task.providerId, err },
              'provider recovered; auto-resume held, the repository is busy',
            );
          } else if (err instanceof MaintenanceStateUnreadable) {
            log.warn(
              { taskId: task.id, providerId: task.providerId, err },
              'provider recovered; auto-resume skipped, the maintenance state could not be read',
            );
          } else {
            log.error(
              { taskId: task.id, providerId: task.providerId, err },
              'provider recovered; auto-resume failed',
            );
          }
          continue;
        }
        if (resumed) {
          // Keep the narrowed step id across the enqueue callback.
          const stepId = task.currentStepId;
          // The reopen returns its committed epoch. Reading it back could stamp
          // this old wakeup with a concurrent Retry's newer epoch.
          await retrying(async () => {
            await getTaskQueue().add(
              TASK_JOB_NAMES.ADVANCE_STEP,
              {
                taskId: task.id,
                userId: task.userId,
                stepId,
                round: task.currentRound ?? 0,
                epoch: resumed.epoch,
              },
              {
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 },
                removeOnComplete: 100,
                removeOnFail: 100,
              },
            );
          }, REDRIVE_RETRY_DELAYS_MS);
          log.info(
            { taskId: task.id, providerId: task.providerId, attempt: task.autoResumeCount + 1 },
            'provider recovered; auto-resumed',
          );
          continue;
        }
        // no-op (already resumed elsewhere) → the task is no longer failed; nothing to notify.
        continue;
      }
      if (watchMode === 'auto' && task.autoResumeCount >= ALLOWANCE_AUTO_RESUME_CAP) {
        log.info(
          { taskId: task.id, cap: ALLOWANCE_AUTO_RESUME_CAP },
          'provider recovered; auto-resume cap reached — notifying instead',
        );
      }
      // Notify (mode 'notify', capped, or no step to resume): stamp the recovery signal. The
      // provider id STAYS set so the notification can name the CLI — the row is already excluded
      // from the armed query above by allowance_replenished_at being non-null.
      await db
        .update(schema.tasks)
        .set({
          allowanceReplenishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.tasks.id, task.id));
      await db.insert(schema.taskEvents).values({
        taskId: task.id,
        taskStepId: null,
        eventType: 'task.allowance_replenished',
        payload: { providerId: task.providerId, reason: task.reason ?? 'rate_limit', via },
      });
      log.info(
        { taskId: task.id, providerId: task.providerId, reason: task.reason ?? 'rate_limit' },
        'provider recovered; notifying',
      );
    } catch (err) {
      log.error(
        { taskId: task.id, providerId: task.providerId, err },
        'provider recovery failed for one task; going on with the others',
      );
    }
  }
}

export function startUsagePollWorker(): Worker {
  const worker = new Worker(
    QUEUE_NAMES.USAGE_POLL,
    safeProcessor(async (_job: Job) => {
      const db = getDb();
      // Ahead of the refresher, because a harvest can only make the user volume FRESHER, and
      // the refresher's yield rule (live work holds this credential's copy) is exactly the
      // case a harvest covers. Landing it first also means resolveToken later in this same
      // tick reads the harvested token, so a meter killed by an expired credential recovers
      // on this tick rather than the next — deadUsageFetchToken is keyed on the token string,
      // so a harvest lifts that gate by itself.
      await harvestInTaskCredentials(db).catch((err) => {
        log.warn({ err }, 'in-task credential harvest failed');
      });
      // Credential rotation rides this tick because the poll worker is the only singleton
      // that runs between tasks — a second refresher racing it would spend the same
      // single-use refresh token twice (the provider Test's Grok renewal is the one other
      // refresher, and it takes the same scope try-lock). It is NOT part of the poll: it must still run when
      // USAGE_WINDOW_ENABLED is off (a user who hides the meters still expects to stay
      // signed in), and it must not be skipped when the poll throws. Hence: ahead of the
      // poll, and separately caught.
      await refreshExpiringCliCredentials(db).catch((err) => {
        log.warn({ err }, 'cli credential refresh sweep failed');
      });
      await runUsagePollTick(db);
    }),
    { connection: getBullRedis(), concurrency: 1 },
  );
  worker.on('failed', (job, err) => {
    log.warn({ jobId: job?.id, err }, 'usage poll tick failed');
  });
  return worker;
}
