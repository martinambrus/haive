import { boundedAdd, addBestEffort } from '../lib/queue-bounded.js';
import { startCliLoginLease, type CliLoginLease } from '@haive/shared/cli-login-lease';
import { getRedis } from '../redis.js';
import {
  cliAuthScope,
  advanceVolumeLoginGeneration,
  type CliAuthProvider,
} from '@haive/shared/cli-auth-state';
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { WebSocketServer, WebSocket } from 'ws';
import type { Job } from 'bullmq';
import Docker from 'dockerode';
import { and, eq } from 'drizzle-orm';
import { schema, tryCliAuthLock, type CliAuthLock } from '@haive/database';
import {
  AMP_PASTE_LOGIN_URL_PREFIX,
  AUTH_URL_PREFIXES,
  CLI_EXEC_JOB_NAMES,
  CLI_LOGIN_CLOSE_CODES,
  INCOMPLETE_ANSI_ESCAPE,
  TOKEN_PASTE_PROVIDERS,
  detectAuthResult,
  encryptCliLoginCandidate,
  secretsService,
  extractDeviceCode,
  extractWrappedUrl,
  logger,
  stripAnsi,
  type EnvelopeEncrypted,
  type CliLoginCreateJobPayload,
  type CliLoginCreateResult,
  type CliProbeJobPayload,
  type CliProbeResult,
  type CliProviderName,
} from '@haive/shared';
import { getDb } from '../db.js';
import { recordAuditEvent } from '../lib/audit.js';
import { saveCliLoginSecret } from '../lib/cli-login-secret.js';
import { isJsonObject } from '../lib/json-object.js';
import { authenticateUpgrade, closeRefused, rejectUpgrade } from '../lib/upgrade-auth.js';
import { guardUpgradeSocket } from '../lib/upgrade-errors.js';
import { getCliExecQueue, getCliExecQueueEvents, getUsagePollQueue } from '../queues.js';
import { attachContainerStream } from './terminal.js';
import { execInContainer } from './docker-exec.js';
import { isForeignOrigin, trustedOrigins } from '../lib/request-origin.js';
import { isUuid } from '../lib/uuid.js';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';

// CLI output, authorization URLs and upstream errors can contain credentials.
// Log only session identifiers, lengths, error classes/codes and fixed messages.
const log = logger.child({ module: 'cli-login-banner-ws' });

const WS_PATH_PREFIX = '/cli-login-banner/';
const RAW_BUFFER_MAX = 64 * 1024;
const CLEAN_BUFFER_MAX = 32 * 1024;
const ANSI_TAIL_MAX = 4096;
// Longest an auth URL may stay open, or the device code printed after it unfinished, counted from
// when the URL first showed, before the end of the output is taken as its end. The CLIs measured so
// far end the URL with a blank line, so this is the fallback for one that prints the URL and waits,
// or repaints under it; a chunk boundary inside the URL or the code is over within the same burst
// of output.
const AUTH_URL_SETTLE_MS = 1_000;
const HEARTBEAT_MS = 15_000;
const PRE_CONTAINER_TIMEOUT_MS = 2 * 60 * 1000;
// The worker's own limit on one sandbox image build (`timeoutMs` in handlers.ts and
// BUILD_TIMEOUT_MS in sandbox-core-image.ts, both 20 min); the api cannot import the worker.
const IMAGE_BUILD_LIMIT_MS = 20 * 60 * 1000;
const BUILD_POLL_MS = 5_000;
const SESSION_TIMEOUT_MS = 10 * 60 * 1000;
// How often the queued dialog is told what it is waiting for. Two queue reads per tick, both
// O(queue length) against Redis, so keep it lazy — the numbers move on the scale of a CLI run
// finishing, not of a spinner.
const QUEUE_REPORT_MS = 2_000;
// Bound on the post-cancel drain only. Reached only when the worker had already picked the job
// up, so it is waiting on its image check and a container create, not on a queue. A first build
// of the image can outlast the drain: the job then stops on its own once it finds the lease gone.
const CONTAINER_TEARDOWN_TIMEOUT_MS = 30_000;
const CANCEL_DRAIN_MS = 2 * 60 * 1000;

/** Raised when the user closes the dialog while a cli-exec job is still queued. Distinct from a
 *  failure so the caller can tear down quietly instead of reporting an error to a dead socket. */
class LoginCancelled extends Error {
  constructor() {
    super('login cancelled');
    this.name = 'LoginCancelled';
  }
}

/** Lets an await race the socket closing. `signal` never resolves — it only rejects — so
 *  `Promise.race([work, abort.signal])` yields the work result or throws LoginCancelled. */
interface AbortHandle {
  aborted: boolean;
  signal: Promise<never>;
  fire: () => void;
}

function createAbortHandle(): AbortHandle {
  let reject!: (err: Error) => void;
  const signal = new Promise<never>((_, rej) => {
    reject = rej;
  });
  // Marks the rejection handled at creation time: nothing awaits `signal` until a race starts,
  // and an unobserved rejection in between would surface as an unhandled rejection warning.
  signal.catch(() => {});
  const handle: AbortHandle = {
    aborted: false,
    signal,
    fire: () => {
      if (handle.aborted) return;
      handle.aborted = true;
      reject(new LoginCancelled());
    },
  };
  return handle;
}

/** How many queued cli-exec jobs are served before `jobId`.
 *
 *  BullMQ pushes a new job onto the HEAD of the wait list (`addStandardJob-9.lua`: LPUSH unless
 *  lifo) and the worker takes from the TAIL (`fetchNextJob.lua`: RPOPLPUSH), so the list is
 *  FIFO with the oldest job last. `getWaiting` hands back LRANGE order, head first, which means
 *  the number of jobs ahead of ours is its distance from the END of that array — the opposite
 *  of the index it is tempting to read. Returns null when the job is not waiting any more.
 *
 *  Prioritized jobs are deliberately not counted: moveToActive drains the plain wait list before
 *  it looks at the prioritized set, so an agent invocation never delays a login. */
export function waitAheadCount(waitingJobIds: readonly string[], jobId: string): number | null {
  const idx = waitingJobIds.indexOf(jobId);
  return idx === -1 ? null : waitingJobIds.length - 1 - idx;
}

const SUPPORTED_PROVIDERS: ReadonlySet<CliProviderName> = new Set<CliProviderName>([
  'claude-code',
  'codex',
  'amp',
  'antigravity',
  // grok: device-code flow, the same shape as codex — it prints a URL plus a
  // short code and polls for approval, so it needs neither a paste-back nor a
  // creds-file poller. Deliberately absent from TOKEN_PASTE_PROVIDERS and from
  // TERMINAL_LOGIN_PROVIDERS for that reason.
  'grok',
]);

// Providers whose login is driven by the user inside an interactive terminal
// (the login modal renders the CLI's TUI in xterm) rather than URL-extraction +
// paste. For these we stream raw container output to the client, forward
// keystrokes to stdin, and detect success purely via the creds-file poller.
// agy's auth is a full-screen TUI whose URL can't be machine-extracted and its
// -p mode caps the auth wait at ~30s, so the user must drive it directly.
const TERMINAL_LOGIN_PROVIDERS: ReadonlySet<CliProviderName> = new Set<CliProviderName>([
  'antigravity',
]);

// Providers whose login is an OAuth DEVICE-CODE flow: the CLI prints an
// authorization URL plus a short user code, the user approves in a browser, and
// the CLI polls for the grant. Nothing is pasted back, so the modal shows the
// code and reports 'awaiting-approval', and success is read from the CLI's own
// stdout rather than from a creds-file poller.
//   - codex: `codex login --device-auth`
//   - grok:  `grok login --device-auth`  ->
//     https://accounts.x.ai/oauth2/device?user_code=XXXX-XXXX, then "Signed in as ..."
//     (both verified against the shipped binary; the code matches the shared
//     DEVICE_CODE_PATTERN and the success line matches detectAuthResult).
//   - amp:   `amp login` -> https://auth.ampcode.com/device?user_code=XXXX-XXXX.
//     amp moved here from the paste-back flow in 0.0.1789200043 and is the one
//     device-code provider that also runs a creds poller, because the credential
//     write is a signal that holds whatever amp prints.
//     Membership is only amp's DEFAULT — the CLI version is a user pin, so an
//     older amp still prints the paste-back page and `session.ampPasteFlow`
//     (read off the URL) puts that session back on the paste path.
const DEVICE_CODE_PROVIDERS: ReadonlySet<CliProviderName> = new Set<CliProviderName>([
  'codex',
  'grok',
  'amp',
]);

interface BannerSession {
  provider: CliAuthProvider;
  releaseAuth: CliAuthLock;
  credentialSave?: Promise<void>;
  ws: WebSocket;
  userId: string;
  providerId: string;
  providerName: CliProviderName;
  containerRowId: string;
  dockerContainerId: string;
  stream: Duplex;
  docker: Docker;
  /** Carried so the post-login probe can be awaited and cancelled on the same terms as the
   *  container create — it queues for the same slots and can wait just as long. */
  abort: AbortHandle;
  pending: { job: Job | null };
  rawBuffer: string;
  cleanBuffer: string;
  ansiTail: string;
  decoder: StringDecoder;
  authUrlSent: boolean;
  /** Armed from when the auth URL first shows without having visibly ended, or without its device
   *  code having shown and ended: see offerAuthUrl. */
  urlSettleTimer: NodeJS.Timeout | null;
  authSuccessSent: boolean;
  tokenSubmitted: boolean;
  tokenSubmittedAt: number | null;
  captureWatchdog: NodeJS.Timeout | null;
  probePending: boolean;
  /** A saved credential asks for a usage tick, sent once the auth lock is released: the tick's
   *  snapshot write takes the same lock and would skip a result fetched while this holds it. */
  usagePollAfterRelease: boolean;
  createdAt: number;
  heartbeat: NodeJS.Timeout;
  timeout: NodeJS.Timeout;
  cleanedUp: boolean;
  credsPoller: NodeJS.Timeout | null;
  // Signature of agy's credential files captured on the poller's first read,
  // so existing credentials are not mistaken for a fresh sign-in.
  credsBaseline: string | null;
  /** amp only: this session's CLI printed the paste-back login URL, so it reads
   *  a code on stdin rather than polling for a browser approval. Resolved from
   *  the URL because amp ships both shapes and the version is a provider pin. */
  ampPasteFlow: boolean;
  urlDebugged: boolean;
  firstChunkLogged: boolean;
  menuAdvanceTimer: NodeJS.Timeout | null;
  menuAdvanceCount: number;
  /** Fire-and-forget timers: the antigravity PTY resizes and the Enter after a token paste. Each is
   *  kept here so cleanupSession can clear it, since one that fired after cleanup would act on a
   *  removed container or write to an ended stream. */
  oneShotTimers: NodeJS.Timeout[];
}

const CAPTURE_TIMEOUT_MS = 60_000;
const CLAUDE_OAUTH_PREFIX = 'sk-ant-oat01-';

// A plausibility floor, not a format length: observed bodies have 95 chars.
const CLAUDE_OAUTH_MIN_BODY_LEN = 90;
const CLAUDE_OAUTH_MAX_BODY_LEN = 512;

function extractClaudeOauthToken(text: string): string | null {
  const start = text.indexOf(CLAUDE_OAUTH_PREFIX);
  if (start < 0) return null;
  // A trailing CR run may join a later LF into one wrap, not a blank line.
  // Keep it in the session buffer until more bytes (or the end flush) resolve it.
  let end = text.length;
  while (text[end - 1] === '\r') end--;
  const lines = text.slice(start + CLAUDE_OAUTH_PREFIX.length, end).split(/\r*\n\r*|\r/);
  const firstLineStart = Math.max(text.lastIndexOf('\n', start), text.lastIndexOf('\r', start)) + 1;
  const firstLineWidth =
    start - firstLineStart + CLAUDE_OAUTH_PREFIX.length + lines[0]!.trimEnd().length;
  let body = '';
  for (let i = 0; i < lines.length; i++) {
    const line = i === 0 ? lines[i]! : lines[i]!.replace(/^[ \t]+/, '');
    const fragment = line.match(/^[A-Za-z0-9_-]*/)?.[0] ?? '';
    if (i > 0) {
      if (line.startsWith(CLAUDE_OAUTH_PREFIX)) break;
      // D3: Mixed text is prose only if 2+ token lines precede it and the prior line
      // is shorter than the first (trim trailing blanks, count leading text); else refuse.
      if (fragment && !/^[ \t]*$/.test(line.slice(fragment.length))) {
        if (i > 1 && lines[i - 1]!.trimEnd().length < firstLineWidth) break;
        return null;
      }
      // A chunk can end mid-token or just after a wrap. Wait for more output
      // before deciding whether its last line continues the capture.
      if (i === lines.length - 1 && /^[A-Za-z0-9_-]*$/.test(line)) return null;
      if (!line) break;
    }
    body += fragment;
    if (body.length > CLAUDE_OAUTH_MAX_BODY_LEN) return null;
    if (fragment.length !== line.length && !/^[ \t]*$/.test(line.slice(fragment.length))) break;
    if (i === lines.length - 1) return null;
  }
  return body.length >= CLAUDE_OAUTH_MIN_BODY_LEN ? CLAUDE_OAUTH_PREFIX + body : null;
}

export interface CliLoginBannerOpts {
  docker?: Docker;
  path?: string;
}

export function installCliLoginBannerWebSocket(
  server: Server,
  opts: CliLoginBannerOpts = {},
): void {
  const docker = opts.docker ?? new Docker();
  const pathPrefix = opts.path ?? WS_PATH_PREFIX;
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    guardUpgradeSocket(socket);
    const rawUrl = req.url ?? '';
    const requestPath = rawUrl.split('?', 1)[0] ?? '';
    if (!rawUrl.startsWith(pathPrefix)) return;
    if (isForeignOrigin(req.headers.origin, req.headers.host, trustedOrigins())) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    void (async () => {
      try {
        log.info({ path: requestPath }, 'banner ws upgrade received');
        const providerId = extractProviderId(rawUrl, pathPrefix);
        if (!providerId) {
          log.warn({ path: requestPath }, 'banner ws reject: invalid providerId');
          rejectUpgrade(socket, 404, 'Not Found');
          return;
        }
        const auth = await authenticateUpgrade(req);
        if (!auth) {
          log.warn({ providerId }, 'banner ws reject: unauthorized');
          rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }
        const db = getDb();
        const provider = await db.query.cliProviders.findFirst({
          where: and(
            eq(schema.cliProviders.id, providerId),
            eq(schema.cliProviders.userId, auth.userId),
          ),
        });
        if (!provider) {
          log.warn({ providerId, userId: auth.userId }, 'banner ws reject: provider not found');
          rejectUpgrade(socket, 404, 'Not Found');
          return;
        }
        if (!SUPPORTED_PROVIDERS.has(provider.name)) {
          log.warn({ providerId, name: provider.name }, 'banner ws reject: unsupported');
          closeRefused(wss, req, socket, head, auth.session, CLI_LOGIN_CLOSE_CODES.UNSUPPORTED);
          return;
        }

        const releaseAuth = await tryCliAuthLock(db, cliAuthScope(provider));
        if (!releaseAuth) {
          closeRefused(wss, req, socket, head, auth.session, CLI_LOGIN_CLOSE_CODES.AUTH_BUSY);
          return;
        }
        const startupDeadline = Date.now() + PRE_CONTAINER_TIMEOUT_MS;
        let startupExpired = false;
        const unclaimedTimeout = setTimeout(() => {
          startupExpired = true;
          log.warn({ providerId }, 'login startup timeout before upgrade');
          void releaseAuth();
          socket.destroy();
        }, PRE_CONTAINER_TIMEOUT_MS);
        if (auth.session.revoked || socket.destroyed) {
          clearTimeout(unclaimedTimeout);
          await releaseAuth();
          return;
        }

        const releaseUnclaimed = () => {
          clearTimeout(unclaimedTimeout);
          void releaseAuth();
        };
        socket.once('close', releaseUnclaimed);
        try {
          // Capture the settings under the lock: a PATCH may have committed after
          // the first read but before we acquired its old scope.
          const lockedProvider = await db.query.cliProviders.findFirst({
            where: and(
              eq(schema.cliProviders.id, providerId),
              eq(schema.cliProviders.userId, auth.userId),
            ),
          });
          if (startupExpired) throw new LoginCancelled();
          if (!lockedProvider || cliAuthScope(lockedProvider) !== cliAuthScope(provider)) {
            socket.removeListener('close', releaseUnclaimed);
            clearTimeout(unclaimedTimeout);
            await releaseAuth();
            closeRefused(
              wss,
              req,
              socket,
              head,
              auth.session,
              CLI_LOGIN_CLOSE_CODES.SETTINGS_CHANGED,
            );
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            clearTimeout(unclaimedTimeout);
            socket.removeListener('close', releaseUnclaimed);
            if (!auth.session.accept(ws)) {
              void releaseAuth();
              return;
            }
            const sessionOpts: RunBannerOpts = {
              ws,
              userId: auth.userId,
              providerId: provider.id,
              providerName: lockedProvider.name,
              provider: lockedProvider,
              releaseAuth,
              startupDeadline,
              docker,
            };
            runBannerSession(sessionOpts).catch(async (err) => {
              // The user closing the dialog unwinds the session through the same throw path as a
              // real failure. It is not one, and the socket it would report to is already gone.
              // The session replaced releaseAuth with a wrapper that also drops the login lease.
              await sessionOpts.releaseAuth();
              if (err instanceof LoginCancelled) {
                log.info({ providerId }, 'login dialog closed by the user');
                return;
              }
              log.error({ error: safeErrorDetails(err), providerId }, 'banner session crashed');
              wsSend(ws, { type: 'error', message: safeErrorMessage(err) });
              try {
                ws.close(1011, 'internal_error');
              } catch {
                // ignore
              }
            });
          });
        } catch (err) {
          socket.removeListener('close', releaseUnclaimed);
          clearTimeout(unclaimedTimeout);
          await releaseAuth();
          throw err;
        }
      } catch (err) {
        log.error({ error: safeErrorDetails(err) }, 'upgrade failed');
        rejectUpgrade(socket, 500, 'Internal Server Error');
      }
    })();
  });

  log.info({ pathPrefix }, 'cli-login-banner websocket installed');
}

interface StartupGuardOpts {
  startupDeadline: number;
  readBuildStatus: () => Promise<string | null>;
  onTimeout: () => void;
  onBuilding: () => void;
  onBuildEnded: () => void;
  pollMs?: number;
  /** Bound on one status read; a read that exceeds it counts as not building. Default pollMs. */
  readTimeoutMs?: number;
  buildLimitMs?: number;
  /** The fresh window after a build ends. */
  windowMs?: number;
}

/** The pre-container startup limit, held back while THIS provider row's image build runs: a first
 *  build can outlast PRE_CONTAINER_TIMEOUT_MS and the worker's login job is still doing it. The
 *  wait is bounded by the build's own limit from the login's start; when the build leaves
 *  `building` (done or failed; a failed one makes the job answer with its refusal) the normal
 *  window starts again from that moment. The decision reads the status column, never a message. */
export function startStartupGuard(opts: StartupGuardOpts): { stop: () => void } {
  const hardLimit = opts.startupDeadline + (opts.buildLimitMs ?? IMAGE_BUILD_LIMIT_MS);
  const windowMs = opts.windowMs ?? PRE_CONTAINER_TIMEOUT_MS;
  const readTimeoutMs = opts.readTimeoutMs ?? opts.pollMs ?? BUILD_POLL_MS;
  let deadline = opts.startupDeadline;
  let building = false;
  let stopped = false;
  let reading = false;
  let timer: NodeJS.Timeout | undefined;

  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void onDeadline(), Math.max(0, deadline - Date.now()));
  };
  const read = async (): Promise<boolean | undefined> => {
    let readTimer: NodeJS.Timeout | undefined;
    try {
      const status = await Promise.race([
        opts.readBuildStatus(),
        new Promise<never>((_, reject) => {
          readTimer = setTimeout(
            () => reject(new Error('build status read timed out')),
            readTimeoutMs,
          );
        }),
      ]);
      return status === 'building';
    } catch (err) {
      log.debug({ error: safeErrorDetails(err) }, 'startup build status read failed');
      return undefined;
    } finally {
      clearTimeout(readTimer);
    }
  };
  const apply = (nowBuilding: boolean) => {
    if (nowBuilding && Date.now() < hardLimit) {
      deadline = hardLimit;
      if (!building) {
        building = true;
        opts.onBuilding();
      }
      arm();
    } else if (!nowBuilding && building) {
      building = false;
      deadline = Date.now() + windowMs;
      opts.onBuildEnded();
      arm();
    }
  };
  const onDeadline = async () => {
    if (stopped) return;
    if (Date.now() >= hardLimit) {
      opts.onTimeout();
      return;
    }
    const nowBuilding = await read();
    if (stopped) return;
    if (nowBuilding && Date.now() < hardLimit) {
      apply(true);
      return;
    }
    opts.onTimeout();
  };
  const poll = setInterval(() => {
    if (stopped || reading) return;
    reading = true;
    void read()
      .then((nowBuilding) => {
        if (!stopped && nowBuilding !== undefined) apply(nowBuilding);
      })
      .finally(() => {
        reading = false;
      });
  }, opts.pollMs ?? BUILD_POLL_MS);
  arm();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (building) {
        building = false;
        opts.onBuildEnded();
      }
    },
  };
}

interface RunBannerOpts {
  startupDeadline: number;
  provider: CliAuthProvider;
  releaseAuth: CliAuthLock;
  ws: WebSocket;
  userId: string;
  providerId: string;
  providerName: CliProviderName;
  docker: Docker;
}

async function runBannerSession(opts: RunBannerOpts): Promise<void> {
  const { ws, userId, providerId, providerName, docker } = opts;

  // Registered BEFORE the first await, not with the session's other listeners further down: the
  // session object does not exist until the container is attached, so until now a dialog closed
  // mid-queue was simply unobserved. The 30s ttl used to bound the damage; without it a job the
  // user gave up on would go on to build a container nobody is attached to.
  const abort = createAbortHandle();
  const startupTimeout = startStartupGuard({
    startupDeadline: opts.startupDeadline,
    readBuildStatus: async () => {
      const row = await getDb().query.cliProviders.findFirst({
        columns: { sandboxImageBuildStatus: true },
        where: eq(schema.cliProviders.id, providerId),
      });
      return row?.sandboxImageBuildStatus ?? null;
    },
    onTimeout: () => {
      log.warn({ providerId }, 'login startup timeout');
      abort.fire();
      wsSend(ws, { type: 'error', message: 'Login took too long to start. Retry the login.' });
      ws.close(1011, 'startup_timeout');
    },
    onBuilding: () =>
      wsSend(ws, {
        type: 'status',
        message: 'The sandbox image is building. The login continues when it is ready.',
      }),
    onBuildEnded: () => wsSend(ws, { type: 'status-cleared' }),
  });
  const heldAuth = opts.releaseAuth;
  let checkingLock = false;
  const lockWatch = setInterval(() => {
    if (checkingLock || abort.aborted) return;
    checkingLock = true;
    void heldAuth
      .assertHeld()
      .catch(() => {
        // A check still in flight when cleanup releases the lock rejects as "released": the
        // session is ending normally, so it must not report a lost lock over its result.
        if (abort.aborted || releasePending) return;
        log.warn({ providerId }, 'login authentication lock lost; stopping session');
        abort.fire();
        wsSend(ws, { type: 'error', message: 'Authentication changed. Retry the login.' });
        ws.close(1011, 'auth_lock_lost');
      })
      .finally(() => {
        checkingLock = false;
      });
  }, 1_000);
  let releasePending: Promise<void> | undefined;
  let lease: CliLoginLease | undefined;
  let released = false;
  opts.releaseAuth = Object.assign(
    async () => {
      clearInterval(lockWatch);
      startupTimeout.stop();
      released = true;
      await (releasePending ??= (async () => {
        try {
          await lease?.stop();
        } catch (err) {
          // Compare-and-delete is best effort during an outage; the TTL is the backstop.
          log.warn({ error: safeErrorDetails(err), providerId }, 'login lease release failed');
        } finally {
          await heldAuth();
        }
      })());
    },
    {
      ownerPid: heldAuth.ownerPid,
      assertHeld: async () => {
        lease?.assertHeld();
        await heldAuth.assertHeld();
        lease?.assertHeld();
      },
    },
  );
  let containerMayWrite = false;
  const pending: { job: Job | null } = { job: null };
  ws.on('close', () => {
    abort.fire();
    // Cancellation stops this browser, not a delegated worker effect. Worker tracking
    // and labelled resources remain authoritative after this backend is released.
    if (!containerMayWrite) void opts.releaseAuth();
    void discardPendingLogin(pending, docker);
  });

  if (ws.readyState !== WebSocket.OPEN) {
    await opts.releaseAuth();
    return;
  }
  wsSend(ws, { type: 'phase', phase: 'starting' });

  try {
    lease = await startCliLoginLease(getRedis(), () => {
      abort.fire();
      wsSend(ws, { type: 'error', message: 'Login session expired. Retry the login.' });
      ws.close(1011, 'login_lease_lost');
    });
    // A close can release the auth lock while the initial Redis write is awaiting its reply.
    if (released || abort.aborted) {
      await lease.stop();
      throw new LoginCancelled();
    }
  } catch (err) {
    await opts.releaseAuth();
    throw err;
  }
  const createResult = await enqueueLoginCreate(
    providerId,
    userId,
    abort,
    ws,
    pending,
    lease.id,
    opts.releaseAuth.ownerPid,
  ).catch(async (err) => {
    await opts.releaseAuth();
    throw err;
  });
  if (!createResult.ok || !createResult.containerRowId || !createResult.dockerContainerId) {
    wsSend(ws, {
      type: 'error',
      message: createResult.error ?? 'Failed to create login container',
      // An image-state refusal carries a code; the dialog words it from the code, not the message.
      ...(createResult.code ? { code: createResult.code } : {}),
    });
    try {
      ws.close(1011, 'create_failed');
    } catch {
      // ignore
    }
    await opts.releaseAuth();
    return;
  }

  const dockerContainer = docker.getContainer(createResult.dockerContainerId);
  let stream: Duplex;
  try {
    const attaching = attachContainerStream(docker, createResult.dockerContainerId).then(
      (attached) => {
        if (abort.aborted) {
          attached.on('error', (err: Error) => {
            log.warn({ error: safeErrorDetails(err), providerId }, 'late attach stream error');
          });
          attached.end();
          attached.destroy();
        }
        return attached;
      },
    );
    stream = await Promise.race([attaching, abort.signal]);
  } catch (err) {
    log.error({ error: safeErrorDetails(err), providerId }, 'attach failed');
    await teardownContainer(createResult.containerRowId, docker, createResult.dockerContainerId);
    await opts.releaseAuth();
    wsSend(ws, { type: 'error', message: 'Failed to attach to login container' });
    try {
      ws.close(1011, 'attach_failed');
    } catch {
      // ignore
    }
    return;
  }

  let activeSession: BannerSession | null = null;
  let startupCleanup: Promise<void> | null = null;
  let heartbeat: NodeJS.Timeout | undefined;
  let timeout: NodeJS.Timeout | undefined;
  const cleanup = (): Promise<void> => {
    if (activeSession) return cleanupSession(activeSession);
    return (startupCleanup ??= (async () => {
      if (heartbeat) clearInterval(heartbeat);
      if (timeout) clearTimeout(timeout);
      try {
        stream.end();
      } catch {
        // ignore
      }
      await teardownContainer(
        createResult.containerRowId!,
        docker,
        createResult.dockerContainerId!,
      );
      await opts.releaseAuth();
    })());
  };

  // Cover the await in start as well as the established session, including errors
  // emitted while ending a failed attach stream.
  stream.on('error', (err: Error) => {
    log.warn({ error: safeErrorDetails(err), providerId }, 'stream error');
    if (activeSession?.probePending) return;
    wsSend(ws, { type: 'error', message: safeErrorMessage(err) });
    void cleanup().catch((error) => {
      log.warn({ error: safeErrorDetails(error), providerId }, 'stream cleanup failed');
    });
    if (!activeSession) {
      try {
        ws.close(1011, 'stream_error');
      } catch {
        // ignore
      }
    }
  });

  try {
    if (abort.aborted) throw new LoginCancelled();

    try {
      await opts.releaseAuth.assertHeld();
      if (abort.aborted) throw new LoginCancelled();
      containerMayWrite = true;
      await Promise.race([dockerContainer.start(), abort.signal]);
    } catch (err) {
      log.error({ error: safeErrorDetails(err), providerId }, 'start failed');
      await cleanup();
      wsSend(ws, { type: 'error', message: 'Failed to start login container' });
      try {
        ws.close(1011, 'start_failed');
      } catch {
        // ignore
      }
      return;
    }

    if (abort.aborted) throw new LoginCancelled();

    // A stream error during start already ended the stream and began teardown.
    if (startupCleanup) {
      await startupCleanup;
      return;
    }

    startupTimeout.stop();
    const session: BannerSession = {
      provider: opts.provider,
      releaseAuth: opts.releaseAuth,
      ws,
      userId,
      providerId,
      providerName,
      containerRowId: createResult.containerRowId,
      dockerContainerId: createResult.dockerContainerId,
      stream,
      docker,
      abort,
      pending,
      rawBuffer: '',
      cleanBuffer: '',
      ansiTail: '',
      decoder: new StringDecoder('utf8'),
      authUrlSent: false,
      urlSettleTimer: null,
      authSuccessSent: false,
      tokenSubmitted: false,
      tokenSubmittedAt: null,
      captureWatchdog: null,
      probePending: false,
      usagePollAfterRelease: false,
      createdAt: Date.now(),
      heartbeat: (heartbeat = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, HEARTBEAT_MS)),
      timeout: (timeout = setTimeout(() => {
        log.info({ providerId }, 'session timeout reached');
        void cleanupSession(session);
      }, SESSION_TIMEOUT_MS)),
      cleanedUp: false,
      credsPoller: null,
      credsBaseline: null,
      ampPasteFlow: false,
      urlDebugged: false,
      firstChunkLogged: false,
      menuAdvanceTimer: null,
      menuAdvanceCount: 0,
      oneShotTimers: [],
    };

    activeSession = session;

    wsSend(ws, {
      type: 'phase',
      // Device-code providers wait on a browser approval; everything else waits on
      // a token/code the user pastes back into the modal.
      phase: DEVICE_CODE_PROVIDERS.has(providerName) ? 'awaiting-approval' : 'awaiting-token',
    });

    if (TERMINAL_LOGIN_PROVIDERS.has(providerName)) {
      // Start polling for the creds file now — success is the token write, not
      // anything parsed from the stream.
      startAntigravityCredsPoller(session);
      // agy's TUI only renders (and prints the OAuth URL) once its PTY has a real
      // winsize. The container is created Tty:true with NO size, so until a resize
      // arrives agy sits at a 0x0 PTY and emits nothing — which is exactly why the
      // field-only flow hung at "Waiting for sign-in URL...". Push a fixed sane
      // size right after start, and once more after agy has opened the PTY, so the
      // hidden flow works without any client xterm attached. (When the debug xterm
      // IS shown it will also send its own resize frames; these are harmless.)
      const sizeTerminalPty = () => {
        session.docker
          .getContainer(session.dockerContainerId)
          .resize({ h: 40, w: 120 })
          .catch((err) => {
            log.warn(
              { error: safeErrorDetails(err), providerId: session.providerId },
              'initial pty resize failed',
            );
          });
      };
      session.oneShotTimers.push(
        setTimeout(sizeTerminalPty, 250),
        setTimeout(sizeTerminalPty, 1200),
      );
    }

    stream.on('data', (chunk: Buffer) => onStreamData(session, chunk));
    stream.on('end', () => {
      offerAuthUrl(session, true);
      captureClaudeOauthToken(session, session.cleanBuffer + '\n\n');
      if (session.probePending) {
        log.info({ providerId }, 'stream ended while probe pending; deferring cleanup');
        return;
      }
      wsSend(ws, { type: 'exit' });
      void cleanupSession(session);
    });

    ws.on('message', async (raw) => {
      if (session.cleanedUp || ws.readyState !== WebSocket.OPEN) return;
      const text = raw.toString();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (!isJsonObject(parsed)) return;
      const msg = parsed as {
        type?: string;
        token?: string;
        data?: string;
        rows?: number;
        cols?: number;
      };
      if (msg.type === 'input' || msg.type === 'token-input') {
        try {
          await session.releaseAuth.assertHeld();
          if (session.cleanedUp || session.abort.aborted) return;
        } catch {
          void cleanupSession(session);
          return;
        }
      }
      if (msg.type === 'input' && typeof msg.data === 'string') {
        // Terminal-login keystrokes (incl. the pasted auth code + Enter) -> stdin.
        try {
          session.stream.write(msg.data);
        } catch (err) {
          log.warn(
            { error: safeErrorDetails(err), providerId: session.providerId },
            'terminal input write failed',
          );
        }
        return;
      }
      if (msg.type === 'resize' && typeof msg.rows === 'number' && typeof msg.cols === 'number') {
        try {
          await session.docker.getContainer(session.dockerContainerId).resize({
            h: msg.rows,
            w: msg.cols,
          });
        } catch (err) {
          log.warn(
            { error: safeErrorDetails(err), providerId: session.providerId },
            'terminal resize failed',
          );
        }
        return;
      }
      if (msg.type === 'token-input' && typeof msg.token === 'string' && msg.token.trim()) {
        const token = msg.token.trim();
        log.info(
          { providerId: session.providerId, tokenLength: token.length },
          'token received, writing to stream',
        );
        wsSend(ws, { type: 'phase', phase: 'submitting' });
        session.tokenSubmitted = true;
        session.tokenSubmittedAt = Date.now();
        session.authSuccessSent = false;
        session.rawBuffer = '';
        session.cleanBuffer = '';
        session.ansiTail = '';
        try {
          // Write the token first, then send Enter as a SEPARATE write on the
          // next tick so claude-code's Ink input registers the paste before it
          // sees the submit keystroke. Sending both in the same write is
          // interpreted as a single paste event and does not trigger submit.
          const wrote = session.stream.write(token);
          session.oneShotTimers.push(
            setTimeout(() => {
              void session.releaseAuth
                .assertHeld()
                .then(() => {
                  if (!session.cleanedUp && !session.abort.aborted) session.stream.write('\r');
                })
                .catch(() => {
                  void cleanupSession(session);
                });
            }, 150),
          );
          log.info({ providerId: session.providerId, wrote }, 'token written');
        } catch (err) {
          log.warn(
            { error: safeErrorDetails(err), providerId: session.providerId },
            'stream write failed',
          );
        }
        if (session.providerName === 'claude-code') {
          startCaptureWatchdog(session);
        } else if (session.providerName === 'antigravity') {
          // agy reads the pasted authorization code on stdin and writes its OAuth
          // credentials under ~/.gemini/antigravity-cli/ on success: the old
          // token or the unified token + session pair. Poll for file changes —
          // the post-paste agy TUI output is unreliable.
          startAntigravityCredsPoller(session);
        }
      } else if (msg.type === 'ping') {
        wsSend(ws, { type: 'pong' });
      }
    });

    ws.on('close', () => {
      void cleanupSession(session);
    });
    ws.on('error', () => {
      void cleanupSession(session);
    });
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** Whether this session's CLI reads a token or code back on stdin. Per-provider
 *  for everything but amp, which ships both shapes: there the answer comes from
 *  the URL the CLI printed and only holds once offerAuthUrl has read it. */
function usesTokenPaste(session: BannerSession): boolean {
  return TOKEN_PASTE_PROVIDERS.has(session.providerName) || session.ampPasteFlow;
}

function canDetectAuth(session: BannerSession): boolean {
  return (
    session.authUrlSent &&
    !session.authSuccessSent &&
    (session.tokenSubmitted || !usesTokenPaste(session))
  );
}

function captureClaudeOauthToken(session: BannerSession, text: string): boolean {
  if (session.cleanedUp || session.providerName !== 'claude-code' || !canDetectAuth(session)) {
    return false;
  }
  const oauthToken = extractClaudeOauthToken(text);
  if (!oauthToken) return false;
  // Fence duplicate captures while verification is pending; wire success follows promotion.
  session.authSuccessSent = true;
  session.probePending = true;
  stopCaptureWatchdog(session);
  log.info(
    {
      providerId: session.providerId,
      tokenLen: oauthToken.length,
    },
    'claude oauth token captured from stdout',
  );
  void saveOauthTokenAndProbe(session, oauthToken);
  return true;
}

/** Sends the auth URL once its end is known. The output arrives in chunks that can stop anywhere
 *  inside the URL, so a URL that merely reaches the end of the buffer is not sent: its head would
 *  go out as the link, with no correction (see extractWrappedUrl). A URL that is open gets
 *  AUTH_URL_SETTLE_MS from when it first showed to end. A device code that has not shown or ended
 *  is held the same way: the frame carries it, read here as the frame is sent, and codex prints it
 *  on a later line than the URL. One wait, counted from the URL's first sight, covers both. `final`
 *  (that time passed, or the stream ended) takes the end of the output as the end of the URL and of
 *  the code. Returns whether a frame was sent.
 *  Nothing is sent once the sign-in has succeeded, because the modal resets its phase on an
 *  `auth-url` frame. Only antigravity can get there with its URL unsent: its creds poller starts
 *  with the session, while every other provider's success follows the URL. */
function offerAuthUrl(session: BannerSession, final: boolean): boolean {
  if (session.authUrlSent || session.cleanedUp || session.authSuccessSent) return false;
  const prefixes = AUTH_URL_PREFIXES[session.providerName] ?? ['https://'];
  const url = extractWrappedUrl(session.rawBuffer, prefixes, final);
  if (!url) {
    if (!final && !session.urlSettleTimer && extractWrappedUrl(session.rawBuffer, prefixes, true)) {
      holdAuthUrl(session);
    }
    return false;
  }
  if (session.providerName === 'amp') {
    session.ampPasteFlow = url.startsWith(AMP_PASTE_LOGIN_URL_PREFIX);
  }
  const tokenPaste = usesTokenPaste(session);
  const wantsCode = DEVICE_CODE_PROVIDERS.has(session.providerName) && !tokenPaste;
  const deviceCode = wantsCode ? extractDeviceCode(session.rawBuffer, final) : undefined;
  if (wantsCode && !deviceCode && !final) {
    holdAuthUrl(session);
    return false;
  }
  if (session.urlSettleTimer) {
    clearTimeout(session.urlSettleTimer);
    session.urlSettleTimer = null;
  }
  if (TERMINAL_LOGIN_PROVIDERS.has(session.providerName)) {
    if (url.length <= (prefixes[0]?.length ?? 0) + 8) return false;
    session.authUrlSent = true;
    log.info(
      { providerId: session.providerId, urlLen: url.length, final },
      'antigravity auth url extracted',
    );
    wsSend(session.ws, { type: 'auth-url', url });
    return true;
  }
  session.authUrlSent = true;
  if (session.providerName === 'amp') {
    // Start in BOTH flows, and start here rather than after a paste: the
    // paste-back flow writes its credential within ~200ms of the paste,
    // faster than the poll cadence, so a baseline taken afterwards would
    // already contain that credential and could never change.
    startAmpCredsPoller(session);
  }
  log.info(
    { providerId: session.providerId, urlLen: url.length, tokenPaste, final },
    'auth url extracted',
  );
  // tokenPaste travels with the URL because the client's own provider set is
  // only a default: for amp it learns the real flow here.
  wsSend(session.ws, { type: 'auth-url', url, deviceCode, tokenPaste });
  return true;
}

/** Starts the one wait on an auth URL that is not ready to send, unless it is running. It is
 *  counted from the first sight, not from the last chunk: output that never goes quiet, such as a
 *  TUI repainting under the URL, must not hold the URL back for good. */
function holdAuthUrl(session: BannerSession): void {
  if (session.urlSettleTimer) return;
  session.urlSettleTimer = setTimeout(() => {
    session.urlSettleTimer = null;
    offerAuthUrl(session, true);
  }, AUTH_URL_SETTLE_MS);
}

function onStreamData(session: BannerSession, chunk: Buffer): void {
  const text = session.decoder.write(chunk);

  if (TERMINAL_LOGIN_PROVIDERS.has(session.providerName)) {
    // Interactive login (agy). DEBUG: raw output is forwarded so the modal can
    // render agy's TUI in an xterm (visibility into the auth-method menu / URL).
    // In parallel we still try to extract the OAuth URL (clickable link + field
    // UX) and auto-advance the menu. We skip detectAuthResult (agy's TUI text
    // would false-positive); success is the creds-file poller.
    if (!session.firstChunkLogged) {
      session.firstChunkLogged = true;
      log.info(
        { providerId: session.providerId, len: text.length },
        'antigravity first stream chunk',
      );
    }
    wsSend(session.ws, { type: 'output', data: text });
    // Once the sign-in succeeded or the session ended there is no URL left to find and no menu to
    // advance. A URL still held as open after a sign-in is never sent (offerAuthUrl), so
    // authUrlSent alone would not stop this.
    if (!session.cleanedUp && !session.authUrlSent && !session.authSuccessSent) {
      session.rawBuffer = appendCapped(session.rawBuffer, text, RAW_BUFFER_MAX);
      if (!offerAuthUrl(session, false)) {
        // Not a failed extraction while the URL is held as open (timer armed).
        if (
          !session.urlDebugged &&
          !session.urlSettleTimer &&
          session.rawBuffer.includes('oauth2')
        ) {
          // Record the failed extraction without copying OAuth output, which can
          // contain authorization codes and other credentials.
          session.urlDebugged = true;
          log.info(
            { providerId: session.providerId },
            'antigravity oauth2 present but URL not extracted',
          );
        }
        // agy's first-run TUI shows an auth-method menu (Google Account
        // highlighted) that needs a single Enter before it prints the OAuth URL.
        // The login modal is field-based — it sends no keystrokes — so without
        // this the session sits forever at "Waiting for sign-in URL...". When
        // agy's output pauses (it is idle at a prompt) and no URL has appeared
        // yet, auto-send Enter to advance. Debouncing means we only press Enter
        // while agy is waiting, never mid-render; and we stop the moment the URL
        // shows (authUrlSent / oauth2 in buffer), so we never submit an empty
        // line at the later "paste code" prompt. Capped to avoid runaway.
        if (session.menuAdvanceTimer) clearTimeout(session.menuAdvanceTimer);
        if (session.menuAdvanceCount < 6) {
          session.menuAdvanceTimer = setTimeout(() => {
            if (session.cleanedUp || session.authUrlSent || session.rawBuffer.includes('oauth2')) {
              return;
            }
            void session.releaseAuth
              .assertHeld()
              .then(() => {
                if (
                  session.cleanedUp ||
                  session.abort.aborted ||
                  session.authUrlSent ||
                  session.rawBuffer.includes('oauth2')
                )
                  return;
                session.menuAdvanceCount += 1;
                session.stream.write('\r');
              })
              .catch(() => {
                void cleanupSession(session);
              });
          }, 1500);
        }
      }
    }
    return;
  }

  session.rawBuffer = appendCapped(session.rawBuffer, text, RAW_BUFFER_MAX);
  const ansiInput = session.ansiTail + text;
  const incomplete = ansiInput.match(INCOMPLETE_ANSI_ESCAPE)?.[0] ?? '';
  session.ansiTail = incomplete.slice(0, ANSI_TAIL_MAX);
  const clean = stripAnsi(incomplete ? ansiInput.slice(0, -incomplete.length) : ansiInput);
  session.cleanBuffer = appendCapped(session.cleanBuffer, clean, CLEAN_BUFFER_MAX);

  // Login stdout can echo pasted codes and print complete or partial tokens.
  // Keep it in the session for parsing, never in diagnostic logs or errors.

  offerAuthUrl(session, false);

  if (!canDetectAuth(session)) return;

  if (session.providerName === 'claude-code') {
    // `claude setup-token` prints the long-lived OAuth token to stdout and
    // does NOT write ~/.claude/.credentials.json. We capture the token from
    // the output stream and persist it to cli_providers.envVars.
    if (captureClaudeOauthToken(session, session.cleanBuffer)) return;
    // Only act on explicit error signals; success for claude-code requires
    // the token pattern above (other 'success' phrasings are misleading here).
    const signal = detectAuthResult(session.cleanBuffer);
    if (signal?.kind === 'error') {
      log.warn({ providerId: session.providerId }, 'auth error detected');
      stopCaptureWatchdog(session);
      wsSend(session.ws, { type: 'error', message: 'Authentication failed. Retry the login.' });
    }
    return;
  }

  // Antigravity success arrives via the creds-file poller started after the user
  // pastes the authorization code. The post-paste agy TUI output is unreliable,
  // so we deliberately skip detectAuthResult here.
  if (session.providerName === 'antigravity') return;

  // What reaches here is codex, grok and amp. The first two announce the grant
  // on stdout ("Signed in as ..."), which detectAuthResult matches. amp's
  // success comes from its creds poller instead; this pass is still run for it
  // because it costs nothing and turns an explicit failure — an expired device
  // code — into an error rather than a nine-minute wait. Both paths are
  // idempotent against authSuccessSent.

  const signal = detectAuthResult(session.cleanBuffer);
  if (signal?.kind === 'success') {
    session.authSuccessSent = true;
    session.probePending = true;
    log.info({ providerId: session.providerId }, 'auth success detected');
    wsSend(session.ws, { type: 'auth-success' });
    void runProbeAndSave(session);
  } else if (signal?.kind === 'error') {
    log.warn({ providerId: session.providerId }, 'auth error detected');
    wsSend(session.ws, { type: 'error', message: 'Authentication failed. Retry the login.' });
  }
}

const AMP_POLL_INTERVAL_MS = 1000;
// The poller starts with the URL, so its window has to cover a person reading
// the page and approving (device flow) or pasting a code (the older one) — not
// the ~10s the post-paste poller used to need. 540 x 1000ms = 9 min, inside the
// 10-min SESSION_TIMEOUT_MS backstop. In the device flow amp closes the window
// first: MEASURED twice, `amp login` exits 1 after ~303s with "Login failed: The
// login code expired", which detectAuthResult reports as an error.
const AMP_POLL_MAX_TRIES = 540;
// Named content signatures (md5) over every file in amp's two auth dirs — the same pair
// the provider mounts as authConfigPaths. A whole-dir signature rather than one
// filename because the device flow's credential path is not documented and the
// paste-back flow's $HOME/.local/share/amp/secrets.json cannot be assumed to
// survive it; MEASURED on amp 0.0.1789200043, those dirs hold device-id.json
// alone and do not change across 45s of device polling, so any change during a
// session is the login writing its credential. Baselined on the first read and
// fired only for new file content, so a credential already on the persistent auth volume
// is never read as a fresh sign-in.
const AMP_CREDS_SIGNATURE = [
  'sh',
  '-c',
  'files=$(find "$HOME/.local/share/amp" "$HOME/.config/amp" -type f 2>/dev/null | sort); ' +
    'if [ -z "$files" ]; then echo none; else printf "%s\\n" "$files" | xargs -r md5sum; fi',
];

// Removal cannot confirm login, including removal of one layout while another
// remains. Only content present now that the first readable baseline lacked does.
function hasNewCredential(signature: string, baseline: string, requireUsable = false): boolean {
  const lines = signature.split('\n');
  if (requireUsable && !lines.includes('usable')) return false;
  const previous = new Set(baseline.split('\n'));
  return lines.some(
    (line) =>
      line !== 'none' &&
      line !== 'usable' &&
      line !== 'unified-ready' &&
      (!requireUsable ||
        !line.endsWith('/antigravity-oauth-token-unified') ||
        lines.includes('unified-ready')) &&
      !previous.has(line),
  );
}

const ANTIGRAVITY_POLL_INTERVAL_MS = 1000;
// Interactive login: the user reads the URL and completes the whole OAuth (incl.
// 2FA / consent) at their own pace AFTER the poller starts, so poll for most of
// the session rather than the ~20s used for paste-back flows. 540 x 1000ms = 9
// min; the 10-min SESSION_TIMEOUT_MS is the hard backstop that tears the session
// (and poller) down.
const ANTIGRAVITY_POLL_MAX_TRIES = 540;
// Every non-empty token contributes its named hash, even before its session
// marker exists. Pair readiness has its own line: an old token cannot make an
// incomplete pair ready, and completing a stale pair is not new token content.
// Session content is not a credential.
const ANTIGRAVITY_CREDS_SIGNATURE = [
  'sh',
  '-c',
  'd="$HOME/.gemini/antigravity-cli"; usable=0; ' +
    'if [ -s "$d/antigravity-oauth-token" ]; then md5sum "$d/antigravity-oauth-token"; usable=1; fi; ' +
    'if [ -s "$d/antigravity-oauth-token-unified" ]; then ' +
    'md5sum "$d/antigravity-oauth-token-unified"; ' +
    'if [ -f "$d/antigravity-oauth-token-unified-session" ]; then echo unified-ready; usable=1; fi; fi; ' +
    'if [ "$usable" = 1 ]; then echo usable; else echo none; fi',
];

/** Polls the login container for a change in amp's auth dirs. amp writes its
 *  credential the moment the login lands — on the browser approval in the device
 *  flow, on the pasted code in the older one — which is a signal that does not
 *  depend on amp's wording. MEASURED on a real device sign-in, amp's own stdout
 *  tripped detectAuthResult first and this never fired; it is the backstop, and
 *  the one that carries the paste flow where stdout was already unreliable.
 *  Errors out after AMP_POLL_MAX_TRIES x interval. Idempotent. */
function startAmpCredsPoller(session: BannerSession): void {
  if (session.cleanedUp) return;
  if (session.credsPoller) return;
  if (session.authSuccessSent) return;
  let tries = 0;
  const poller = setInterval(() => {
    tries += 1;
    if (session.cleanedUp) {
      clearInterval(poller);
      return;
    }
    void execInContainer(session.docker, session.dockerContainerId, AMP_CREDS_SIGNATURE)
      .then((result) => {
        if (session.cleanedUp || session.authSuccessSent) {
          clearInterval(poller);
          session.credsPoller = null;
          return;
        }
        const signature = result.stdout.trim();
        if (!signature) {
          // The command prints none for empty dirs; empty stdout is unreadable.
          log.warn({ providerId: session.providerId, tries }, 'amp creds signature unreadable');
        } else if (session.credsBaseline === null) {
          // First read establishes the baseline. A credential already present at
          // session start (an authenticated provider on the persistent auth
          // volume, or an expired one still on disk) must NOT be read as a fresh
          // sign-in, or the modal fires success before the user has approved
          // anything and the probe then runs against the same dead credential.
          session.credsBaseline = signature;
          log.info({ providerId: session.providerId }, 'amp creds baseline captured');
        } else if (hasNewCredential(signature, session.credsBaseline)) {
          clearInterval(poller);
          session.credsPoller = null;
          session.authSuccessSent = true;
          session.probePending = true;
          log.info({ providerId: session.providerId }, 'amp creds written (new sign-in)');
          wsSend(session.ws, { type: 'auth-success' });
          void runProbeAndSave(session);
          return;
        }
        if (tries >= AMP_POLL_MAX_TRIES) {
          clearInterval(poller);
          session.credsPoller = null;
          log.warn(
            { providerId: session.providerId, tries },
            'amp credential not written before poll timeout',
          );
          wsSend(session.ws, {
            type: 'error',
            message: session.ampPasteFlow
              ? 'Amp wrote no credentials after the code paste. The code may be wrong or expired — retry the login.'
              : 'Amp wrote no credentials before the approval window closed. The device code may have expired — retry the login.',
          });
        }
      })
      .catch((err) => {
        log.warn(
          { error: safeErrorDetails(err), providerId: session.providerId },
          'amp creds poll exec failed',
        );
      });
  }, AMP_POLL_INTERVAL_MS);
  session.credsPoller = poller;
  log.info({ providerId: session.providerId }, 'amp creds poller started');
}

/** Polls the login container for changes to agy's OAuth credential files.
 *  Fires auth-success + runProbeAndSave when usable credentials include a new token line; errors
 *  out after ANTIGRAVITY_POLL_MAX_TRIES × interval. Idempotent. */
function startAntigravityCredsPoller(session: BannerSession): void {
  if (session.cleanedUp) return;
  if (session.credsPoller) return;
  if (session.authSuccessSent) return;
  let tries = 0;
  const poller = setInterval(() => {
    tries += 1;
    if (session.cleanedUp) {
      clearInterval(poller);
      return;
    }
    void execInContainer(session.docker, session.dockerContainerId, ANTIGRAVITY_CREDS_SIGNATURE)
      .then((result) => {
        if (session.cleanedUp || session.authSuccessSent) {
          clearInterval(poller);
          session.credsPoller = null;
          return;
        }
        const signature = result.stdout.trim();
        if (!signature) {
          log.warn(
            { providerId: session.providerId, tries },
            'antigravity creds signature unreadable',
          );
        } else if (session.credsBaseline === null) {
          // First read establishes the baseline. A token already present at
          // session start (already-authenticated provider on the persistent auth
          // volume, or a stale/expired token still on disk) must NOT be read as a
          // fresh sign-in — otherwise the modal fires a false "auth-success"
          // before any OAuth URL, and re-login after expiry can never complete.
          session.credsBaseline = signature;
          log.info(
            { providerId: session.providerId, present: signature.split('\n').includes('usable') },
            'antigravity creds baseline captured',
          );
        } else if (hasNewCredential(signature, session.credsBaseline, true)) {
          // Token file (re)written during this session = a genuine sign-in.
          clearInterval(poller);
          session.credsPoller = null;
          session.authSuccessSent = true;
          session.probePending = true;
          log.info(
            { providerId: session.providerId },
            'antigravity creds file written (new sign-in)',
          );
          wsSend(session.ws, { type: 'auth-success' });
          void runProbeAndSave(session);
          return;
        }
        if (tries >= ANTIGRAVITY_POLL_MAX_TRIES) {
          clearInterval(poller);
          session.credsPoller = null;
          log.warn(
            { providerId: session.providerId, tries },
            'antigravity token file not written before poll timeout',
          );
          wsSend(session.ws, {
            type: 'error',
            message:
              'Antigravity did not write credentials after the code paste. The code may be wrong or expired — retry the login.',
          });
        }
      })
      .catch((err) => {
        log.warn(
          { error: safeErrorDetails(err), providerId: session.providerId },
          'antigravity creds poll exec failed',
        );
      });
  }, ANTIGRAVITY_POLL_INTERVAL_MS);
  session.credsPoller = poller;
  log.info({ providerId: session.providerId }, 'antigravity creds poller started');
}

/** Watchdog that fires if the claude oauth token never appears in stdout. */
function startCaptureWatchdog(session: BannerSession): void {
  if (session.captureWatchdog) return;
  session.captureWatchdog = setTimeout(() => {
    if (session.cleanedUp || session.authSuccessSent) return;
    log.warn({ providerId: session.providerId }, 'oauth token not captured before timeout');
    wsSend(session.ws, {
      type: 'error',
      message: `No OAuth token detected after ${Math.round(CAPTURE_TIMEOUT_MS / 1000)}s. Retry the login.`,
    });
    void cleanupSession(session);
  }, CAPTURE_TIMEOUT_MS);
}

function stopCaptureWatchdog(session: BannerSession): void {
  if (session.captureWatchdog) {
    clearTimeout(session.captureWatchdog);
    session.captureWatchdog = null;
  }
}

/** Verify this capture in isolation before replacing the active encrypted credential. */
async function saveOauthTokenAndProbe(session: BannerSession, oauthToken: string): Promise<void> {
  const assertActive = async (): Promise<void> => {
    await session.releaseAuth.assertHeld();
    if (session.abort.aborted || session.cleanedUp || session.ws.readyState !== WebSocket.OPEN) {
      throw new LoginCancelled();
    }
  };
  try {
    await assertActive();
    const candidate = encryptCliLoginCandidate(
      session.userId,
      session.providerId,
      oauthToken,
      await secretsService.getMasterKek(),
    );
    await assertActive();
    const result = await enqueueProbe(
      session.providerId,
      session.userId,
      session.abort,
      session.ws,
      session.pending,
      candidate,
    );
    await assertActive();
    if (result?.ok !== true || result.cli?.ok !== true || result.cli.authStatus !== 'ok') {
      wsSend(session.ws, {
        type: 'error',
        message:
          'Captured credentials could not be verified. Existing credentials were kept. Retry the login.',
      });
      return;
    }
    session.credentialSave = saveCliLoginSecret(
      getDb(),
      session.userId,
      session.providerId,
      oauthToken,
      assertActive,
      true,
    );
    await session.credentialSave;
    session.usagePollAfterRelease = true;
    log.info({ providerId: session.providerId }, 'verified oauth token saved to encrypted secret');
    // The browser's lost-result recovery treats auth-success as proof of durable storage.
    wsSend(session.ws, { type: 'auth-success' });
    wsSend(session.ws, { type: 'saved', result });
  } catch (err) {
    if (err instanceof LoginCancelled) {
      log.info({ providerId: session.providerId }, 'login dialog closed while verifying');
      return;
    }
    log.error(
      { error: safeErrorDetails(err), providerId: session.providerId },
      'save-token/probe failed',
    );
    wsSend(session.ws, {
      type: 'error',
      message: 'Failed to save credentials or verify the login. Retry the login.',
    });
  } finally {
    session.probePending = false;
    void cleanupSession(session);
  }
}

async function runProbeAndSave(session: BannerSession): Promise<void> {
  try {
    // Keep audit and completion stamping inside the promise cleanup awaits, so a
    // close during either write cannot release the credential lock early.
    session.credentialSave = (async () => {
      await session.releaseAuth.assertHeld();
      // The CLI already wrote its credential. Audit it before attempting the stamp.
      await recordAuditEvent(getDb(), {
        actorUserId: session.userId,
        action: 'cli_provider.login',
        targetType: 'cli_provider',
        targetId: session.providerId,
        metadata: { source: 'volume' },
      });
      await session.releaseAuth.assertHeld();
      await advanceVolumeLoginGeneration(getDb(), session.provider);
    })();
    await session.credentialSave;
    // The CLI wrote its credential into the volume; the tick follows the lock release.
    session.usagePollAfterRelease = true;
    const result = await enqueueProbe(
      session.providerId,
      session.userId,
      session.abort,
      session.ws,
      session.pending,
    );
    log.info(
      {
        providerId: session.providerId,
        authStatus: result?.cli?.authStatus,
        wsOpen: session.ws.readyState === WebSocket.OPEN,
      },
      'probe returned, sending saved',
    );
    wsSend(session.ws, { type: 'saved', result });
  } catch (err) {
    // The volume-based login already landed, so a cancel during
    // verification is the user leaving, not a failure to report.
    if (err instanceof LoginCancelled) {
      log.info({ providerId: session.providerId }, 'login dialog closed while verifying');
      return; // the finally below still clears probePending and tears the session down
    }
    log.error(
      { error: safeErrorDetails(err), providerId: session.providerId },
      'post-login probe failed',
    );
    wsSend(session.ws, {
      type: 'error',
      message: err instanceof Error ? safeErrorMessage(err) : 'post-login probe failed',
    });
  } finally {
    session.probePending = false;
    void cleanupSession(session);
  }
}

/** Await a cli-exec job with no deadline, telling the dialog what it is waiting for and giving
 *  up the moment the user closes it.
 *
 *  Replaces a 30s ttl that was wrong by orders of magnitude: these jobs share the cli-exec
 *  worker's concurrency with agent invocations that hold a slot for minutes, so a busy machine
 *  was reported to the user as a broken provider. There is deliberately no replacement
 *  per-job deadline: the enclosing login startup/session timers bound the auth hold
 *  while this helper reports queue state and observes cancellation.
 */
async function awaitQueuedJob<T>(job: Job, abort: AbortHandle, ws: WebSocket): Promise<T> {
  const queue = getCliExecQueue();
  let announced = false;
  const report = async (): Promise<void> => {
    try {
      const state = await job.getState();
      if (state !== 'waiting' && state !== 'delayed' && state !== 'prioritized') return;
      // Split the active jobs by KIND rather than reporting one total. A bare count reads as
      // "your tasks are busy" and sends the user to look at their own work: MEASURED
      // 2026-08-24, four stale `cli-refresh-versions` jobs held every slot while the user's
      // tasks were paused, and the dialog said "4 jobs are using them all". Only INVOKE spawns
      // an agent; everything else here is CLI upkeep the user did not start.
      const [active, waiting] = await Promise.all([
        queue.getActive(0, -1),
        queue.getWaiting(0, -1),
      ]);
      const agents = active.filter((j) => j?.name === CLI_EXEC_JOB_NAMES.INVOKE).length;
      const service = active.length - agents;
      const ahead = waitAheadCount(
        waiting.map((j) => j.id ?? ''),
        job.id ?? '',
      );
      // Gone from the wait list between the two reads — it is starting, so say nothing rather
      // than publish a position that no longer exists.
      if (ahead === null) return;
      announced = true;
      wsSend(ws, { type: 'queue', running: active.length, agents, service, ahead });
    } catch (err) {
      log.debug({ error: safeErrorDetails(err), jobId: job.id }, 'queue position read failed');
    }
  };
  void report();
  const ticker = setInterval(() => void report(), QUEUE_REPORT_MS);
  try {
    return (await Promise.race([
      job.waitUntilFinished(getCliExecQueueEvents()),
      abort.signal,
    ])) as T;
  } finally {
    clearInterval(ticker);
    // Only if we ever said "queued": an unmatched clear would blank a panel the dialog never
    // showed, and on the idle path the dialog must look exactly as it did before.
    if (announced) wsSend(ws, { type: 'queue-cleared' });
  }
}

/** Undo whatever a closed dialog left behind.
 *
 *  Order matters: a job still in the wait list can simply be removed, but one the worker has
 *  already picked up will go on to build a container that nobody is attached to, and removing
 *  its record first would lose the only handle on that container. So a running job is allowed
 *  to finish and its container is destroyed instead. Best-effort throughout — this runs on a
 *  socket that is already gone, and there is nobody left to report a failure to. */
type LoginCleanupOutcome = 'cancelled' | 'removed' | 'unknown';

async function discardPendingLogin(
  pending: { job: Job | null },
  docker: Docker,
): Promise<LoginCleanupOutcome> {
  const job = pending.job;
  if (!job) return 'unknown';
  try {
    const state = await job.getState();
    if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
      await job.remove();
      log.info({ jobId: job.id }, 'login cancelled while queued; job removed');
      return 'cancelled';
    }
  } catch (err) {
    log.debug({ error: safeErrorDetails(err), jobId: job.id }, 'queued-job removal skipped');
  }
  try {
    const result = (await job.waitUntilFinished(
      getCliExecQueueEvents(),
      CANCEL_DRAIN_MS,
    )) as CliLoginCreateResult;
    if (result?.containerRowId && result.dockerContainerId) {
      const outcome = await teardownContainer(
        result.containerRowId,
        docker,
        result.dockerContainerId,
      );
      log.info({ jobId: job.id, outcome }, 'cancelled login cleanup completed');
      return outcome;
    }
  } catch (err) {
    log.debug(
      { error: safeErrorDetails(err), jobId: job.id },
      'cancelled login completion unknown; worker tracking and reaper retain authority',
    );
  }
  return 'unknown';
}

async function enqueueLoginCreate(
  providerId: string,
  userId: string,
  abort: AbortHandle,
  ws: WebSocket,
  pending: { job: Job | null },
  leaseId: string,
  authLockPid?: number,
): Promise<CliLoginCreateResult> {
  const queue = getCliExecQueue();
  const payload: CliLoginCreateJobPayload = { providerId, userId, leaseId, authLockPid };
  const job = await boundedAdd(() =>
    queue.add(CLI_EXEC_JOB_NAMES.LOGIN_CREATE, payload, {
      removeOnComplete: true,
      removeOnFail: true,
    }),
  );
  pending.job = job;
  return awaitQueuedJob<CliLoginCreateResult>(job, abort, ws);
}

async function enqueueProbe(
  providerId: string,
  userId: string,
  abort: AbortHandle,
  ws: WebSocket,
  pending: { job: Job | null },
  oauthCandidate?: EnvelopeEncrypted,
): Promise<CliProbeResult> {
  if (abort.aborted) throw new LoginCancelled();
  const queue = getCliExecQueue();
  const payload: CliProbeJobPayload = {
    providerId,
    userId,
    targetMode: 'cli',
    ...(oauthCandidate ? { oauthCandidate } : {}),
  };
  const job = await boundedAdd(() =>
    queue.add(CLI_EXEC_JOB_NAMES.PROBE, payload, {
      removeOnComplete: true,
      removeOnFail: true,
    }),
  );
  pending.job = job;
  if (abort.aborted) {
    // A close can arrive while Redis accepts the job, before pending.job was assigned.
    // A running candidate has no active-secret or health writes and can finish harmlessly.
    try {
      await job.remove();
    } catch {
      /* already active or removed */
    }
    throw new LoginCancelled();
  }
  return awaitQueuedJob<CliProbeResult>(job, abort, ws);
}

function requestUsagePoll(): void {
  void addBestEffort(
    () =>
      getUsagePollQueue().add('usage-poll-tick', {}, { removeOnComplete: true, removeOnFail: 10 }),
    'usage poll wake-up failed; repeatable poll will retry',
  );
}

async function cleanupSession(session: BannerSession): Promise<void> {
  if (session.cleanedUp) return;
  session.cleanedUp = true;
  session.abort.fire();
  stopCaptureWatchdog(session);
  if (session.credsPoller) {
    clearInterval(session.credsPoller);
    session.credsPoller = null;
  }
  if (session.menuAdvanceTimer) {
    clearTimeout(session.menuAdvanceTimer);
    session.menuAdvanceTimer = null;
  }
  for (const t of session.oneShotTimers) clearTimeout(t);
  session.oneShotTimers = [];
  if (session.urlSettleTimer) {
    clearTimeout(session.urlSettleTimer);
    session.urlSettleTimer = null;
  }
  clearInterval(session.heartbeat);
  clearTimeout(session.timeout);
  try {
    session.stream.end();
  } catch {
    // ignore
  }
  await teardownContainer(session.containerRowId, session.docker, session.dockerContainerId);
  // A close can race the awaited completion stamp/promotion. Never let sign-out enter that gap.
  await session.credentialSave?.catch(() => {});
  await session.releaseAuth();
  if (session.usagePollAfterRelease) requestUsagePoll();
  try {
    if (session.ws.readyState === WebSocket.OPEN) {
      session.ws.close(1000, 'session_ended');
    }
  } catch {
    // ignore
  }
}

/** A timeout bounds the caller only. The underlying removal keeps its late completion hook. */
export async function removeLoginContainer(
  remove: () => Promise<unknown>,
  retire: () => Promise<unknown>,
  timeoutMs: number = CONTAINER_TEARDOWN_TIMEOUT_MS,
  context: { containerRowId?: string; dockerContainerId?: string } = {},
): Promise<'removed' | 'unknown'> {
  let timer: NodeJS.Timeout | undefined;
  const removing = (async (): Promise<'removed' | 'unknown'> => {
    try {
      await remove();
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 404) {
        log.warn({ ...context, err }, 'docker remove failed');
        return 'unknown';
      }
    }
    try {
      await retire();
      return 'removed';
    } catch (err) {
      log.warn({ ...context, err }, 'container row update failed');
      return 'unknown';
    }
  })();
  try {
    return await Promise.race([
      removing,
      new Promise<'unknown'>((resolve) => {
        timer = setTimeout(() => resolve('unknown'), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function teardownContainer(
  containerRowId: string,
  docker: Docker,
  dockerContainerId: string,
): Promise<'removed' | 'unknown'> {
  const outcome = await removeLoginContainer(
    () => docker.getContainer(dockerContainerId).remove({ force: true }),
    () =>
      getDb()
        .update(schema.containers)
        .set({ status: 'destroyed', destroyedAt: new Date() })
        .where(eq(schema.containers.id, containerRowId)),
    CONTAINER_TEARDOWN_TIMEOUT_MS,
    { containerRowId, dockerContainerId },
  );
  if (outcome === 'unknown')
    log.warn(
      { containerRowId, dockerContainerId },
      'login removal unconfirmed; retaining row for the worker reaper',
    );
  return outcome;
}

function extractProviderId(rawUrl: string, pathPrefix: string): string | null {
  const qIndex = rawUrl.indexOf('?');
  const pathOnly = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  if (!pathOnly.startsWith(pathPrefix)) return null;
  const remainder = pathOnly.slice(pathPrefix.length);
  return isUuid(remainder) ? remainder : null;
}

function appendCapped(prior: string, chunk: string, max: number): string {
  const combined = prior + chunk;
  return combined.length > max ? combined.slice(-max) : combined;
}

function wsSend(ws: WebSocket, data: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(data));
  } catch {
    // ignore
  }
}
