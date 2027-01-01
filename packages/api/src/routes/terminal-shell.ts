import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { Redis } from 'ioredis';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import {
  TERMINAL_CLOSE_CODES,
  TERMINAL_CTL_CHANNEL_PREFIX,
  TERMINAL_PROVIDER_DISABLED_MESSAGE,
  TERMINAL_REPOSITORY_REBUILT_MESSAGE,
  TERMINAL_WORKDIR_CHANNEL_PREFIX,
  TERMINAL_IN_CHANNEL_PREFIX,
  TERMINAL_OUT_CHANNEL_PREFIX,
  TERMINAL_EXIT_KEY_PREFIX,
  TERMINAL_REPLY_CHANNEL_PREFIX,
  TERMINAL_REQUEST_CHANNEL,
  TERMINAL_SESSION_PREFIX,
  terminalSessionKey,
  logger,
  isReadOnlyLocalRepo,
  terminalClientFrameSchema,
  type TerminalCloseRequest,
  type TerminalOpenProgress,
  type TerminalOpenRequest,
  type TerminalOpenResult,
} from '@haive/shared';
import { getDb } from '../db.js';
import { getPatientRedis, getRedis } from '../redis.js';
import { authenticateUpgrade, closeRefused, rejectUpgrade } from '../lib/upgrade-auth.js';
import { guardUpgradeSocket } from '../lib/upgrade-errors.js';
import { isForeignOrigin, trustedOrigins } from '../lib/request-origin.js';
import { isCanonicalUuid } from '../lib/uuid.js';

const log = logger.child({ module: 'terminal-shell-ws' });
const WS_PATH_PREFIX = '/terminal-shell/';
const WS_REPO_PATH_PREFIX = '/terminal-repo-shell/';
const KEEPALIVE_INTERVAL_MS = 30_000;
const OPEN_REPLY_TIMEOUT_MS = 15_000;
// Allow one worker image build plus the usual attachment budget, measured from the initial open.
export const OPEN_BUILD_TIMEOUT_MS = 20 * 60_000 + OPEN_REPLY_TIMEOUT_MS;

/** Time limits for one shell open. Tests pass small values; production uses the defaults. */
export interface ShellOpenLimits {
  buildTimeoutMs?: number;
}

interface TerminalShellWsOptions {
  path?: string;
  repoPath?: string;
}

/** Per-(user, task, provider) interactive shell WS bridge.
 *  URL: /terminal-shell/{taskId}/{cliProviderId}.
 *  API holds the WS but no docker socket — it forwards bytes to the worker
 *  via Redis pub/sub. Worker spawns the container + PTY and replies with a
 *  sessionId. Refcount is owned by API alone (HINCRBY on attach/detach);
 *  worker only writes container metadata. */
export function installTerminalShellWebSocket(
  server: Server,
  opts: TerminalShellWsOptions = {},
): void {
  const pathPrefix = opts.path ?? WS_PATH_PREFIX;
  const repoPathPrefix = opts.repoPath ?? WS_REPO_PATH_PREFIX;
  const wss = new WebSocketServer({ noServer: true });

  // Boot-time refcount reset. On API restart, any prior session entries in
  // redis carry refcount values that referenced the dead process's WS
  // instances. Without this reset the reaper would skip those entries
  // forever (refcount > 0 short-circuit) and the containers would survive
  // until the next manual cleanup. We're the only API instance per
  // deployment, so it is safe to zero everything at boot.
  void resetStaleRefcounts().catch((err) => log.warn({ err }, 'boot refcount reset failed'));

  server.on('upgrade', (req, socket, head) => {
    guardUpgradeSocket(socket);
    const rawUrl = req.url ?? '';
    const isRepo = rawUrl.startsWith(repoPathPrefix);
    const isTask = rawUrl.startsWith(pathPrefix);
    if (!isRepo && !isTask) return;
    if (isForeignOrigin(req.headers.origin, req.headers.host, trustedOrigins())) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (hasMalformedId(rawUrl, isRepo ? repoPathPrefix : pathPrefix)) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    void (async () => {
      try {
        const auth = await authenticateUpgrade(req);
        if (!auth) {
          rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }

        if (isRepo) {
          const ids = extractRepoIds(rawUrl, repoPathPrefix);
          if (!ids) {
            rejectUpgrade(socket, 404, 'Not Found');
            return;
          }
          const ownership = await verifyRepoOwnership(
            ids.repositoryId,
            ids.cliProviderId,
            auth.userId,
          );
          if (!ownership.ok) {
            if ('closeCode' in ownership)
              closeRefused(wss, req, socket, head, auth.session, ownership.closeCode);
            else rejectUpgrade(socket, 404, 'Not Found');
            return;
          }
          if (auth.session.revoked) return;
          wss.handleUpgrade(req, socket, head, (ws) => {
            if (!auth.session.accept(ws)) return;
            runScopedShellSession(
              ws,
              auth.userId,
              'repo',
              ids.repositoryId,
              ids.cliProviderId,
            ).catch((err) => {
              log.error(
                { err, repositoryId: ids.repositoryId, cliProviderId: ids.cliProviderId },
                'repo shell session crashed',
              );
              try {
                ws.close(1011, 'internal_error');
              } catch {
                // ignore
              }
            });
          });
          return;
        }

        const ids = extractIds(rawUrl, pathPrefix);
        if (!ids) {
          rejectUpgrade(socket, 404, 'Not Found');
          return;
        }
        const ownership = await verifyOwnership(ids.taskId, ids.cliProviderId, auth.userId);
        if (!ownership) {
          rejectUpgrade(socket, 404, 'Not Found');
          return;
        }
        if (ownership.taskTerminal === false) {
          closeRefused(
            wss,
            req,
            socket,
            head,
            auth.session,
            TERMINAL_CLOSE_CODES.TASK_TERMINAL_DISABLED,
          );
          return;
        }
        if (!ownership.providerEnabled) {
          closeRefused(
            wss,
            req,
            socket,
            head,
            auth.session,
            TERMINAL_CLOSE_CODES.PROVIDER_DISABLED,
          );
          return;
        }
        if (auth.session.revoked) return;
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (!auth.session.accept(ws)) return;
          runShellSession(ws, auth.userId, ids.taskId, ids.cliProviderId).catch((err) => {
            log.error(
              { err, taskId: ids.taskId, cliProviderId: ids.cliProviderId },
              'shell session crashed',
            );
            try {
              ws.close(1011, 'internal_error');
            } catch {
              // ignore
            }
          });
        });
      } catch (err) {
        log.error({ err, path: rawUrl.split(/[?#]/)[0] }, 'shell upgrade failed');
        rejectUpgrade(socket, 500, 'Internal Server Error');
      }
    })();
  });

  log.info({ pathPrefix, repoPathPrefix }, 'terminal-shell websocket installed');
}

export async function runShellSession(
  ws: WebSocket,
  userId: string,
  taskId: string,
  cliProviderId: string,
  limits: ShellOpenLimits = {},
): Promise<void> {
  return runScopedShellSession(ws, userId, 'task', taskId, cliProviderId, limits);
}

export async function runScopedShellSession(
  ws: WebSocket,
  userId: string,
  scope: 'task' | 'repo',
  scopeId: string,
  cliProviderId: string,
  limits: ShellOpenLimits = {},
): Promise<void> {
  const correlationId = randomUUID();
  const replyChannel = `${TERMINAL_REPLY_CHANNEL_PREFIX}${correlationId}`;

  // Subscriber connection — ioredis subscribe-mode monopolises the socket so
  // we can't share with the publisher. duplicate() inherits config.
  const subscriber = getPatientRedis().duplicate();
  // Defensive error listener. ioredis emits 'error' on the instance for
  // socket-level failures; without a listener Node crashes the process. The
  // refcount fix triggers this because cleanup() can call subscriber.quit()
  // while openSession's subscribe() is still pending — the pending subscribe
  // rejects with "Connection is closed" and propagates as unhandled.
  subscriber.on('error', (err) => {
    log.debug({ err, correlationId }, 'subscriber error');
  });
  await subscriber.connect().catch(() => undefined);
  if (ws.readyState !== WebSocket.OPEN) {
    await subscriber.quit().catch(() => undefined);
    return;
  }
  const publisher = getPatientRedis();

  // Refcount/cleanup state — set up BEFORE the openSession await. React
  // StrictMode mounts the InteractiveShell effect twice; the first mount's
  // cleanup fires `ws.close()` while we're still awaiting the worker reply.
  // If we registered ws.on('close') only AFTER that await (the previous
  // implementation), the close event slipped past with no listener — and
  // then we still hincrby +1 when the reply arrived. Net: orphan +1 per
  // StrictMode cycle, refcount never returns to 0, reaper never kills the
  // container.
  let refcountHeld = false;
  let registryKey: string | null = null;
  let outChannel: string | null = null;
  let cleanupRan = false;
  let awaitingReply = false;
  let sessionId: string | null = null;

  // The image build can outlast a proxy's idle timeout before the PTY attaches.
  const keepalive = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }
  }, KEEPALIVE_INTERVAL_MS);

  const cleanup = async () => {
    if (cleanupRan) return;
    cleanupRan = true;
    clearInterval(keepalive);
    if (sessionId) closeShell(sessionId);
    if (outChannel) await subscriber.unsubscribe(outChannel).catch(() => undefined);
    await subscriber.quit().catch(() => undefined);
    if (refcountHeld && registryKey) {
      refcountHeld = false;
      const newCount = await publisher.hincrby(registryKey, 'refcount', -1);
      if (newCount < 0) await publisher.hset(registryKey, 'refcount', '0');
      await publisher.hset(registryKey, 'lastSeenAt', String(Date.now()));
      log.info(
        { sessionId, scope, scopeId, cliProviderId, refcountAfter: Math.max(0, newCount) },
        'shell session closed',
      );
    } else {
      log.info(
        { scope, scopeId, cliProviderId, sessionId, correlationId },
        'shell ws closed before refcount acquired (likely StrictMode double-mount)',
      );
    }
  };

  ws.on('close', () => {
    clearInterval(keepalive);
    // Once published, keep listening until the bounded reply gives us the PTY id to close.
    if (!awaitingReply) void cleanup();
  });
  ws.on('error', (err) => {
    log.warn({ err, sessionId }, 'ws error');
  });

  const reply = await openSession({
    subscriber,
    onBuilding: () => sendJson(ws, { type: 'building' }),
    beginPublish: () => {
      awaitingReply = !cleanupRan && ws.readyState === WebSocket.OPEN;
      return awaitingReply;
    },
    correlationId,
    replyChannel,
    userId,
    scope,
    scopeId,
    cliProviderId,
    buildTimeoutMs: limits.buildTimeoutMs ?? OPEN_BUILD_TIMEOUT_MS,
  }).catch((err) => {
    log.warn({ err, scope, scopeId, cliProviderId, correlationId }, 'open-session request failed');
    return { ok: false as const, error: safeErrorMessage(err) } satisfies TerminalOpenResult;
  });

  awaitingReply = false;

  if (!reply.ok) {
    if (!cleanupRan) sendJson(ws, { type: 'error', message: reply.error });
    try {
      // Only a known code is passed on, with its own sentence: an unknown code or an
      // over-long reason would make close() throw and leave the socket open.
      if ('closeCode' in reply && reply.closeCode === TERMINAL_CLOSE_CODES.REPOSITORY_REBUILT)
        ws.close(TERMINAL_CLOSE_CODES.REPOSITORY_REBUILT, TERMINAL_REPOSITORY_REBUILT_MESSAGE);
      else if ('closeCode' in reply && reply.closeCode === TERMINAL_CLOSE_CODES.PROVIDER_DISABLED)
        ws.close(TERMINAL_CLOSE_CODES.PROVIDER_DISABLED, TERMINAL_PROVIDER_DISABLED_MESSAGE);
      else ws.close(1011, 'open_failed');
    } catch {
      // ignore
    }
    await cleanup();
    return;
  }

  sessionId = reply.sessionId;
  const containerName = reply.containerName;
  const shell = reply.shell;
  const inChannel = `${TERMINAL_IN_CHANNEL_PREFIX}${sessionId}`;
  const ctlChannel = `${TERMINAL_CTL_CHANNEL_PREFIX}${sessionId}`;
  outChannel = `${TERMINAL_OUT_CHANNEL_PREFIX}${sessionId}`;
  registryKey = terminalSessionKey(userId, scope, scopeId, cliProviderId);

  if (cleanupRan || ws.readyState !== WebSocket.OPEN) {
    // The socket closed while the worker was opening. Release its PTY without taking a count.
    log.info(
      { scope, scopeId, cliProviderId, sessionId, correlationId },
      'shell ws closed during openSession — skipping refcount',
    );
    await cleanup();
    return;
  }

  const failAttach = (err: unknown): never => {
    clearInterval(keepalive);
    throw err;
  };

  // Refcount += 1. Reaper only kills container when refcount==0 AND idle > grace.
  await publisher.hincrby(registryKey, 'refcount', 1).catch(failAttach);
  refcountHeld = true;
  await publisher.hset(registryKey, 'lastSeenAt', String(Date.now())).catch(failAttach);

  // Race window: ws.close() may have fired while hincrby was in flight.
  // If cleanup already ran, refcountHeld was false at that time → no -1
  // was issued for our +1. Undo it now. (Both commands are issued on the
  // same publisher; redis preserves submission order so this nets to 0.)
  if (cleanupRan) {
    // Cleanup may already have released the count during the lastSeenAt write.
    if (!refcountHeld) return;
    refcountHeld = false;
    const undoCount = await publisher.hincrby(registryKey, 'refcount', -1).catch(() => null);
    if (undoCount !== null && undoCount < 0) {
      await publisher.hset(registryKey, 'refcount', '0').catch(() => undefined);
    }
    await publisher.hset(registryKey, 'lastSeenAt', String(Date.now())).catch(() => undefined);
    log.info(
      { sessionId, scope, scopeId, cliProviderId, refcountAfter: Math.max(0, undoCount ?? 0) },
      'shell session closed during attach — refcount undone',
    );
    return;
  }

  const workdirChannel = `${TERMINAL_WORKDIR_CHANNEL_PREFIX}${sessionId}`;
  await subscriber.subscribe(outChannel, workdirChannel).catch(failAttach);
  if (cleanupRan) return;

  let exited = false;
  const deliverExit = (raw: string): void => {
    if (exited) return;
    exited = true;
    const restarted = raw === JSON.stringify({ type: 'exit', reason: 'restart' });
    const providerDisabled = raw === JSON.stringify({ type: 'exit', reason: 'provider_disabled' });
    const rebuilt = raw === JSON.stringify({ type: 'exit', reason: 'repository_rebuilt' });
    sendJson(
      ws,
      rebuilt
        ? { type: 'exit', reason: 'repository_rebuilt' }
        : restarted
          ? { type: 'exit', reason: 'restart' }
          : { type: 'exit' },
    );
    try {
      ws.close(
        rebuilt
          ? TERMINAL_CLOSE_CODES.REPOSITORY_REBUILT
          : providerDisabled
            ? TERMINAL_CLOSE_CODES.PROVIDER_DISABLED
            : 1000,
        rebuilt
          ? TERMINAL_REPOSITORY_REBUILT_MESSAGE
          : providerDisabled
            ? TERMINAL_PROVIDER_DISABLED_MESSAGE
            : 'pty_ended',
      );
    } catch {
      // ignore
    }
  };

  subscriber.on('message', (channel, raw) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (channel === workdirChannel) {
      try {
        const { workdirMismatch } = JSON.parse(raw) as { workdirMismatch?: unknown };
        sendJson(ws, { type: 'workdir', workdirMismatch: workdirMismatch ?? null });
      } catch {
        // a malformed probe reply changes nothing on the page
      }
      return;
    }
    if (channel !== outChannel) return;
    // Worker publishes raw PTY bytes (utf8 string). One special JSON message:
    // {"type":"exit"} signals the PTY ended (process exit / container gone).
    if (raw.startsWith('{"type":"exit"')) {
      deliverExit(raw);
      return;
    }
    sendJson(ws, { type: 'output', data: raw });
  });

  ws.on('message', async (raw) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString());
    } catch {
      sendJson(ws, { type: 'error', message: 'invalid json' });
      return;
    }
    const result = terminalClientFrameSchema.safeParse(parsed);
    if (!result.success) {
      sendJson(ws, { type: 'error', message: 'invalid frame' });
      return;
    }
    const frame = result.data;
    if (frame.type === 'input') {
      // Input bytes go raw on the in-channel; worker writes them to the PTY
      // stdin. No control-byte stripping — the user wants Ctrl+C to work.
      await publisher.publish(inChannel, frame.data).catch((err) => {
        log.warn({ err, sessionId }, 'publish input failed');
      });
    } else if (frame.type === 'resize') {
      await publisher
        .publish(ctlChannel, JSON.stringify({ type: 'resize', cols: frame.cols, rows: frame.rows }))
        .catch((err) => {
          log.warn({ err, sessionId }, 'publish resize failed');
        });
    } else if (frame.type === 'restart_shell') {
      if (scope !== 'task') {
        sendJson(ws, { type: 'error', message: 'restart is only available for a task shell' });
        return;
      }
      await publisher
        .publish(ctlChannel, JSON.stringify({ type: 'restart_shell', userId }))
        .catch((err) => {
          log.warn({ err, sessionId }, 'publish restart failed');
        });
    } else if (frame.type === 'probe_workdir') {
      if (scope !== 'task') return;
      await publisher
        .publish(ctlChannel, JSON.stringify({ type: 'probe_workdir' }))
        .catch((err) => {
          log.warn({ err, sessionId }, 'publish workdir probe failed');
        });
    } else if (frame.type === 'ping') {
      sendJson(ws, { type: 'pong' });
    }
    // set_control_passthrough is a no-op here — shell terminal always passes
    // control chars through (it's the whole point).
  });

  // Sent once the handler above is in place: the page resizes the moment it reads this.
  sendJson(ws, {
    type: 'connected',
    sessionId,
    containerName,
    shell,
    ...(reply.workdirMismatch ? { workdirMismatch: reply.workdirMismatch } : {}),
  });
  // A PTY that ended before the subscribe above published its one exit frame to nobody.
  const endedBefore = await publisher
    .get(`${TERMINAL_EXIT_KEY_PREFIX}${sessionId}`)
    .catch(() => null);
  if (endedBefore !== null && ws.readyState === WebSocket.OPEN) deliverExit(endedBefore);
}

function closeShell(sessionId: string): void {
  // Only this socket's tmux client should detach. Other tabs share the container.
  const close: TerminalCloseRequest = { op: 'close', sessionId };
  void getPatientRedis()
    .publish(TERMINAL_REQUEST_CHANNEL, JSON.stringify(close))
    .catch((err) => {
      log.warn({ ...safeErrorDetails(err), sessionId }, 'shell close publication failed');
    });
}

interface OpenSessionArgs {
  onBuilding: () => void;
  beginPublish: () => boolean;
  subscriber: ReturnType<typeof getPatientRedis>;
  correlationId: string;
  replyChannel: string;
  userId: string;
  scope: 'task' | 'repo';
  scopeId: string;
  cliProviderId: string;
  buildTimeoutMs: number;
}

function openSession(args: OpenSessionArgs): Promise<TerminalOpenResult> {
  const { subscriber, correlationId, replyChannel } = args;
  return new Promise<TerminalOpenResult>((resolve, reject) => {
    let settled = false;
    const startedAt = Date.now();
    let deadline = startedAt + OPEN_REPLY_TIMEOUT_MS;
    const timeout = () => {
      cleanup();
      reject(new Error('worker did not reply within timeout'));
    };
    let timer = setTimeout(timeout, OPEN_REPLY_TIMEOUT_MS);
    let building = false;

    const onMessage = (channel: string, raw: string) => {
      if (channel !== replyChannel) return;
      try {
        const parsed = JSON.parse(raw) as TerminalOpenResult | TerminalOpenProgress;
        if ('status' in parsed && parsed.status === 'building') {
          const now = Date.now();
          if (settled || now >= deadline) return;
          deadline = Math.min(now + OPEN_REPLY_TIMEOUT_MS, startedAt + args.buildTimeoutMs);
          clearTimeout(timer);
          timer = setTimeout(timeout, deadline - now);
          if (!building) args.onBuilding();
          building = true;
          return;
        }
        if (!('ok' in parsed)) throw new Error('invalid shell open reply');
        if (settled) {
          if (parsed.ok) closeShell(parsed.sessionId);
          return;
        }
        cleanup(true);
        resolve(parsed);
      } catch (err) {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const cleanup = (receivedReply = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detach = () => subscriber.off('message', onMessage);
      // Until Redis processes UNSUBSCRIBE, a late success can still count us as its listener.
      if (receivedReply) detach();
      void subscriber.unsubscribe(replyChannel).then(detach, detach);
    };

    subscriber.on('message', onMessage);
    subscriber
      .subscribe(replyChannel)
      .then(() => {
        // A patient subscription can finish after the timer has abandoned this open.
        if (settled || Date.now() >= deadline) return;
        if (!args.beginPublish()) {
          cleanup();
          resolve({ ok: false, error: 'socket closed before shell open' });
          return;
        }
        const payload: TerminalOpenRequest = {
          op: 'open',
          supportsBuildStatus: true,
          correlationId,
          userId: args.userId,
          cliProviderId: args.cliProviderId,
          scope: args.scope,
          ...(args.scope === 'repo' ? { repositoryId: args.scopeId } : { taskId: args.scopeId }),
        };
        // An open must never queue offline or replay on reconnect after its caller has left.
        return getRedis().publish(TERMINAL_REQUEST_CHANNEL, JSON.stringify(payload));
      })
      .catch((err) => {
        // Either subscribe or publish failed (most commonly: subscriber.quit()
        // was called from runShellSession's cleanup because the WS died
        // during the open window). The timer may have rejected first; reject
        // is idempotent so the second call is a no-op. This catch must exist
        // — Node v24 exits the process on unhandled rejections by default.
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
  });
}

interface OwnershipResult {
  taskTerminal: boolean;
  providerEnabled: boolean;
}

async function verifyOwnership(
  taskId: string,
  cliProviderId: string,
  userId: string,
): Promise<OwnershipResult | null> {
  const db = getDb();
  const task = await db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { userId: true, status: true },
  });
  if (!task || task.userId !== userId) return null;
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, cliProviderId),
    columns: { userId: true, enabled: true },
  });
  if (!provider || provider.userId !== userId) return null;
  // Enabled on 'failed': only a definitive end (completed/cancelled) reaps the worktree,
  // so a failed task is still the state a user recovers from — the same reason the ddev,
  // app-runner and IDE containers are kept alive on 'failed' (cleanupTaskContainers). This
  // upgrade gate runs BEFORE openSession, so it is the binding one: the worker's own gate
  // (terminal-session-manager.openSession) and the web tab (tasks/[id]/page.tsx) already
  // read it this way, and a 'failed' here rejected the handshake 409 before either ran.
  const terminalDisabled = task.status === 'completed' || task.status === 'cancelled';
  return { taskTerminal: !terminalDisabled, providerEnabled: provider.enabled };
}

type RepoOwnershipResult = { ok: true } | { ok: false } | { ok: false; closeCode: number };

/** Repo-scope ownership + eligibility. Unlike tasks, repositories never "end";
 *  the gates are ownership, readiness, and source (read-only local-path repos
 *  are bound read-only end to end so they can't host a write/commit terminal;
 *  writable-local repos live in the volume and can). */
async function verifyRepoOwnership(
  repositoryId: string,
  cliProviderId: string,
  userId: string,
): Promise<RepoOwnershipResult> {
  const db = getDb();
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { userId: true, status: true, source: true, writable: true },
  });
  if (!repo || repo.userId !== userId) return { ok: false };
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, cliProviderId),
    columns: { userId: true, enabled: true },
  });
  if (!provider || provider.userId !== userId) {
    return { ok: false };
  }
  if (isReadOnlyLocalRepo(repo)) {
    return {
      ok: false,
      closeCode: TERMINAL_CLOSE_CODES.REPO_READ_ONLY,
    };
  }
  if (repo.status !== 'ready') {
    return {
      ok: false,
      closeCode: TERMINAL_CLOSE_CODES.REPO_NOT_READY,
    };
  }
  if (!provider.enabled) {
    return { ok: false, closeCode: TERMINAL_CLOSE_CODES.PROVIDER_DISABLED };
  }
  return { ok: true };
}

function parseTwoSegmentPath(rawUrl: string, pathPrefix: string): [string, string] | null {
  const qIdx = rawUrl.indexOf('?');
  const pathOnly = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  if (!pathOnly.startsWith(pathPrefix)) return null;
  const parts = pathOnly.slice(pathPrefix.length).split('/').filter(Boolean);
  if (parts.length !== 2) return null;
  const [a, b] = parts as [string, string];
  if (!a || !b) return null;
  return [a, b];
}

function hasMalformedId(rawUrl: string, pathPrefix: string): boolean {
  const parsed = parseTwoSegmentPath(rawUrl, pathPrefix);
  return parsed !== null && !parsed.every(isCanonicalUuid);
}

export function extractIds(
  rawUrl: string,
  pathPrefix: string,
): { taskId: string; cliProviderId: string } | null {
  const parsed = parseTwoSegmentPath(rawUrl, pathPrefix);
  return parsed ? { taskId: parsed[0], cliProviderId: parsed[1] } : null;
}

export function extractRepoIds(
  rawUrl: string,
  pathPrefix: string,
): { repositoryId: string; cliProviderId: string } | null {
  const parsed = parseTwoSegmentPath(rawUrl, pathPrefix);
  return parsed ? { repositoryId: parsed[0], cliProviderId: parsed[1] } : null;
}

function sendJson(ws: WebSocket, frame: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // ignore
  }
}

/** On api boot, zero every terminal session refcount: the sockets that held them died with the
 *  previous process. A session nobody held keeps its lastSeenAt, so a genuinely idle one still
 *  reaps on schedule. One that was held gets lastSeenAt = now: its tab is about to reconnect, and
 *  the time its last socket attached would read as idle for hours, so the worker's reaper could
 *  remove its container in the first sweep. Mirrors the editor registry's `resetStaleIdeRefcounts`. */
export async function resetStaleRefcounts(redis: Redis = getPatientRedis()): Promise<void> {
  let cursor = '0';
  let cleared = 0;
  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      `${TERMINAL_SESSION_PREFIX}*`,
      'COUNT',
      '100',
    );
    cursor = next;
    for (const key of keys) {
      const current = await redis.hget(key, 'refcount').catch(() => null);
      if (current && current !== '0') {
        const held = Number.parseInt(current, 10) > 0;
        await redis
          .hset(key, 'refcount', '0', ...(held ? ['lastSeenAt', String(Date.now())] : []))
          .catch(() => undefined);
        cleared += 1;
      }
    }
  } while (cursor !== '0');
  if (cleared > 0) {
    log.info({ cleared }, 'cleared stale terminal session refcounts on boot');
  }
}
