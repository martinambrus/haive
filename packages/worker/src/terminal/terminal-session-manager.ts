import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import {
  registerCheckoutTerminalCloser,
  withInteractiveCheckout,
} from '../repo/interactive-checkout.js';
import { pinnedTaskStepIds } from '@haive/shared/modularity';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Duplex } from 'node:stream';
import Docker from 'dockerode';
import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  TERMINAL_CTL_CHANNEL_PREFIX,
  TERMINAL_WORKDIR_CHANNEL_PREFIX,
  TERMINAL_IN_CHANNEL_PREFIX,
  TERMINAL_OUT_CHANNEL_PREFIX,
  TERMINAL_EXIT_KEY_PREFIX,
  TERMINAL_EXIT_KEY_TTL_SECONDS,
  TERMINAL_REPLY_CHANNEL_PREFIX,
  TERMINAL_CLOSE_CODES,
  TERMINAL_REQUEST_CHANNEL,
  terminalSessionKey,
  logger,
  type TerminalControlFrame,
  type TerminalOpenProgress,
  type TerminalOpenRequest,
  type TerminalOpenResult,
  type TerminalRequest,
  type TerminalWorkdirMismatch,
} from '@haive/shared';
import type { Redis } from 'ioredis';
import { createRedisConnection } from '@haive/shared';
import { safeErrorDetails, scrubErrorPaths } from '@haive/shared/logger';
import {
  ensureShellContainer,
  seedShellTrust,
  type EnsureShellContainerResult,
} from './terminal-container.js';
import { TerminalProviderDisabledError } from './provider-disabled-error.js';
import {
  resolveRepoMount,
  resolveTaskRepoMount,
  resolveTaskSandboxWorkdir,
} from '../queues/cli-exec-queue.js';
import type { DockerVolumeMount } from '../sandbox/docker-runner.js';
import {
  lookupInRepoMount,
  repoGitDataBoundary,
  type GitDataBoundary,
} from '../queues/cli-exec/gitfile-mask.js';
import { containerRepoBoundary, mountsIdentity } from '../sandbox/runner-mounts.js';
import { WORKTREE_SUBDIR } from '../repo/worktree-paths.js';
import { SANDBOX_WORKDIR } from '../sandbox/sandbox-runner.js';
import type { McpServerSpec } from '../sandbox/mcp-config.js';
import { buildDefaultMcpServers } from '../sandbox/mcp-config.js';
import { resolveRepoGitDirectory } from '../sandbox/git-mcp-root.js';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import { providerPlainEnv, resolveProviderSecrets } from '../secrets/provider-secrets.js';
import { resolveGitEnv, type GitEnvScope } from '../secrets/user-git-identity.js';

const log = logger.child({ module: 'terminal-session-manager' });

const TMUX_SESSION = 'haive-task';
const STOP_WAIT_MS = 5_000;
// Repeat well inside the API's 15 s reply window.
const BUILD_NOTICE_INTERVAL_MS = 5_000;
const SHUTDOWN_REPLY = JSON.stringify({
  ok: false,
  error: 'the worker is shutting down; open the terminal again once it is back',
} satisfies TerminalOpenResult);

/** A task shell's mounts match the agent sandbox: the boundary of the repository root, and the
 *  worktree the shell starts in writable, with its own boundary. */
async function taskShellMounts(
  repoMount: DockerVolumeMount,
  ptyWorkingDir: string,
  hasRepo: boolean,
): Promise<GitDataBoundary & { identity: string }> {
  const root = await containerRepoBoundary(repoMount, { hasRepo });
  const { source, subpath } = repoMount;
  const rel = posix.relative(SANDBOX_WORKDIR, ptyWorkingDir);
  if (hasRepo && subpath && rel.startsWith(`${WORKTREE_SUBDIR}/`)) {
    const { entry } = await lookupInRepoMount(subpath, rel);
    if (entry?.kind === 'directory') {
      const own = { source, target: ptyWorkingDir, subpath: `${subpath}/${rel}` };
      const inner = await repoGitDataBoundary(own, { hasWorktree: false, hasRepo });
      const boundary = {
        mounts: [...root.mounts, own, ...inner.mounts],
        masks: [...root.masks, ...inner.masks],
      };
      // A recreated directory can take over the inode number, so the birth time is in too. The
      // device number is not: it can change on remount.
      const { ino, birthtimeMs } = entry.stats;
      return { ...boundary, identity: mountsIdentity(boundary, `${rel}:${ino}:${birthtimeMs}`) };
    }
  }
  return { ...root, identity: mountsIdentity(root) };
}

interface SessionState {
  sessionId: string;
  userId: string;
  scope: 'task' | 'repo';
  scopeId: string;
  providerId: string;
  containerId: string;
  shell: 'bash' | 'sh';
  // dockerode exec stream is bidirectional Duplex when Tty=true. Writes send
  // PTY stdin; reads emit PTY stdout/stderr (raw, not multiplexed).
  ptyStream: Duplex;
  ptyHandle: Docker.Exec;
  inChannel: string;
  ctlChannel: string;
  outChannel: string;
  /** The turn sequence at this session's attach, before its exec, to tell whether a restart ended it. */
  attachedAt: number;
  /** Revocation owns the exit notification, including any late PTY end. */
  providerDisabled?: boolean;
  repositoryId?: string | null;
  repositoryRebuilt?: boolean;
}

export interface TerminalSessionManagerOptions {
  db: Database;
  redis: Redis;
  subscriberRedis?: Redis;
  docker?: Docker;
  buildMcpServers?: (
    userId: string,
    taskId: string,
    gates: { hasRepo: boolean; hasGitDirectory: boolean },
  ) => Promise<McpServerSpec[]>;
}

// Owns per-(user,task,provider) shell containers and the PTY plumbing that
// links them to the API WebSocket. Subscribes to the global open/close
// request channel and per-session in/ctl channels.
export class TerminalSessionManager {
  private readonly db: Database;
  private readonly redis: Redis;
  private readonly subscriber: Redis;
  private readonly ownsSubscriber: boolean;
  private readonly docker: Docker;
  private readonly buildMcpServers: (
    userId: string,
    taskId: string,
    gates: { hasRepo: boolean; hasGitDirectory: boolean },
  ) => Promise<McpServerSpec[]>;
  private readonly sessions = new Map<string, SessionState>();
  /** The turn sequence at which a restart last killed each container's tmux session. Set before the
   *  kill, since a client can end before the kill returns, so any session attached until then is counted. */
  private readonly restartedAt = new Map<string, number>();
  /** Orders restarts and attaches causally; a millisecond clock ties when one follows the other. */
  private turnSeq = 0;
  /** One open probe-and-attach or one restart per container at a time, so a restart never lands
   *  between an open's probe and its attach, and two restarts never undo each other's mark. */
  private readonly containerTurns = new Map<string, Promise<void>>();
  /** Per-(user,task,provider) in-flight ensureShellContainer call. Two
   *  near-simultaneous opens (React StrictMode double-mount, or two browser
   *  tabs racing) would otherwise both call createContainer and one would
   *  hit a 409. This map collapses concurrent ensures into a single call.
   *  Cleared after the promise settles. */
  private readonly ensureInFlight = new Map<
    string,
    { result: Promise<EnsureShellContainerResult>; building: Promise<void> }
  >();
  /** An open belongs to its handler until stop takes over its final reply. */
  private readonly pendingOpens = new Map<TerminalOpenRequest, NodeJS.Timeout | undefined>();
  private started = false;
  private unregisterCheckoutCloser?: () => void;

  constructor(opts: TerminalSessionManagerOptions) {
    this.db = opts.db;
    this.redis = opts.redis;
    this.docker = opts.docker ?? new Docker();
    this.buildMcpServers = opts.buildMcpServers ?? defaultBuildMcpServers;
    if (opts.subscriberRedis) {
      this.subscriber = opts.subscriberRedis;
      this.ownsSubscriber = false;
    } else {
      const url = process.env.REDIS_URL;
      if (!url) throw new Error('REDIS_URL not set; cannot create subscriber connection');
      this.subscriber = createRedisConnection(url);
      this.ownsSubscriber = true;
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unregisterCheckoutCloser = registerCheckoutTerminalCloser((id) =>
      this.closeRepository(id),
    );
    await this.subscriber.subscribe(TERMINAL_REQUEST_CHANNEL);
    this.subscriber.on('message', (channel, raw) => {
      this.handleSubscriberMessage(channel, raw).catch((err) => {
        log.error({ err, channel }, 'subscriber handler threw');
      });
    });
    log.info({ channel: TERMINAL_REQUEST_CHANNEL }, 'terminal session manager started');
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.unregisterCheckoutCloser?.();
    // Send all refusals before any teardown can stall, under the same stop deadline.
    const refusals = Array.from(this.pendingOpens, ([{ correlationId }, timer]) => {
      clearInterval(timer);
      return this.redis
        .publish(TERMINAL_REPLY_CHANNEL_PREFIX + correlationId, SHUTDOWN_REPLY)
        .catch((err) =>
          log.warn({ ...safeErrorDetails(err), correlationId }, 'shell refusal failed'),
        );
    });
    this.pendingOpens.clear();
    const stopping = (async () => {
      for (const session of this.sessions.values()) {
        await this.teardownSession(session, 'manager-stop').catch(() => undefined);
      }
      this.sessions.clear();
      await this.subscriber.unsubscribe(TERMINAL_REQUEST_CHANNEL).catch(() => undefined);
      if (this.ownsSubscriber) {
        await this.subscriber.quit().catch(() => undefined);
      }
    })();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        log.warn(
          { sessions: [...this.sessions.keys()], waitMs: STOP_WAIT_MS },
          `terminal manager still stopping after ${STOP_WAIT_MS / 1000} s; going on without it`,
        );
        resolve();
      }, STOP_WAIT_MS);
      void Promise.all([stopping, ...refusals]).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async handleSubscriberMessage(channel: string, raw: string): Promise<void> {
    if (channel === TERMINAL_REQUEST_CHANNEL) {
      const req = parseRequest(raw);
      if (!req) return;
      if (req.op === 'open') {
        const replyChannel = `${TERMINAL_REPLY_CHANNEL_PREFIX}${req.correlationId}`;
        if (!this.started) {
          await this.redis.publish(replyChannel, SHUTDOWN_REPLY);
          return;
        }
        this.pendingOpens.set(req, undefined);
        const reply = await this.openSession(req).catch((err): TerminalOpenResult => ({
          ok: false,
          error: scrubErrorPaths(err),
          ...(err instanceof TerminalProviderDisabledError
            ? { closeCode: TERMINAL_CLOSE_CODES.PROVIDER_DISABLED }
            : err instanceof CheckoutUnavailableError
              ? { closeCode: TERMINAL_CLOSE_CODES.REPOSITORY_REBUILT }
              : {}),
        }));
        if (this.pendingOpens.delete(req)) {
          // A timeout or API restart can leave no listener to learn the id and close this PTY.
          let delivered = false;
          try {
            delivered = (await this.redis.publish(replyChannel, JSON.stringify(reply))) > 0;
          } finally {
            if (reply.ok && !delivered) {
              const session = this.sessions.get(reply.sessionId);
              if (session) await this.teardownSession(session, 'open-undelivered');
            }
          }
          return;
        }
        // stop() began while this open ran, and its own pass may have ended before this session was added.
        for (const session of this.sessions.values()) {
          await this.teardownSession(session, 'manager-stop').catch(() => undefined);
        }
        return;
      }
      if (req.op === 'close-provider') {
        await Promise.all(
          [...this.sessions.values()]
            .filter(
              (session) =>
                session.userId === req.userId && session.providerId === req.cliProviderId,
            )
            .map(async (session) => {
              // teardown removes the input routing synchronously, before any Redis wait.
              session.providerDisabled = true;
              const teardown = this.teardownSession(session, 'provider-disabled');
              const exit = JSON.stringify({ type: 'exit', reason: 'provider_disabled' });
              await Promise.all([teardown, this.publishExit(session, exit)]).catch((err) =>
                log.warn({ err, sessionId: session.sessionId }, 'provider shell closure failed'),
              );
            }),
        );
        return;
      }
      if (req.op === 'close') {
        const session = this.sessions.get(req.sessionId);
        if (session) await this.teardownSession(session, 'api-close').catch(() => undefined);
        return;
      }
      return;
    }
    if (channel.startsWith(TERMINAL_IN_CHANNEL_PREFIX)) {
      const sid = channel.slice(TERMINAL_IN_CHANNEL_PREFIX.length);
      const session = this.sessions.get(sid);
      if (!session) return;
      session.ptyStream.write(raw);
      return;
    }
    if (channel.startsWith(TERMINAL_CTL_CHANNEL_PREFIX)) {
      const sid = channel.slice(TERMINAL_CTL_CHANNEL_PREFIX.length);
      const session = this.sessions.get(sid);
      if (!session) return;
      const frame = parseControlFrame(raw);
      if (!frame) return;
      if (frame.type === 'resize') {
        await session.ptyHandle
          .resize({ h: frame.rows, w: frame.cols })
          .catch((err) => log.warn({ err, sid }, 'pty resize failed'));
      } else if (frame.type === 'probe_workdir') {
        if (session.scope !== 'task') return;
        const expected = await resolveTaskSandboxWorkdir(this.db, session.scopeId);
        const mismatch = await this.probeWorkdirMismatch(session.containerId, expected);
        await this.redis
          .publish(
            `${TERMINAL_WORKDIR_CHANNEL_PREFIX}${sid}`,
            JSON.stringify({ workdirMismatch: mismatch ?? null }),
          )
          .catch((err) => log.warn({ err, sid }, 'workdir probe reply failed'));
      } else if (frame.type === 'restart_shell') {
        if (session.scope !== 'task' || session.userId !== frame.userId) {
          log.warn({ sid, scope: session.scope }, 'restart_shell refused');
          return;
        }
        const container = session.containerId;
        const endTurn = await this.containerTurn(container);
        const before = this.restartedAt.get(container);
        this.restartedAt.set(container, ++this.turnSeq);
        const killed = await this.runInContainer(container, [
          'tmux',
          'kill-session',
          '-t',
          TMUX_SESSION,
        ])
          .then((r) => {
            if (r.exitCode !== 0)
              log.warn({ sid, exitCode: r.exitCode }, 'tmux kill-session failed');
            return r.exitCode === 0;
          })
          .catch((err) => {
            log.warn({ err, sid }, 'tmux kill-session failed');
            return false;
          });
        if (!killed) {
          if (before === undefined) this.restartedAt.delete(container);
          else this.restartedAt.set(container, before);
        }
        endTurn();
      }
    }
  }

  /** Resolve the env an interactive shell should see for this provider:
   *  decrypted secrets + provider.envVars + git identity, run through the
   *  adapter's `buildShellEnv` so per-CLI aliases (e.g. zai's
   *  ANTHROPIC_AUTH_TOKEN) land. Empty object on missing provider.
   *
   *  `gitScope` carries whichever key this terminal's scope has — a repo terminal has
   *  no task — so a repository bound to a credential with its own commit identity
   *  gets that identity instead of the user's global one. */
  private async resolveProviderShellEnv(
    gitScope: GitEnvScope,
    providerId: string,
  ): Promise<Record<string, string>> {
    const provider = await this.db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, providerId),
    });
    if (!provider || provider.userId !== gitScope.userId) return {};
    const [secrets, gitEnv] = await Promise.all([
      resolveProviderSecrets(this.db, providerId),
      resolveGitEnv(this.db, gitScope),
    ]);
    const adapter = cliAdapterRegistry.has(provider.name)
      ? cliAdapterRegistry.get(provider.name)
      : null;
    if (!adapter) {
      return { ...providerPlainEnv(provider), ...secrets, ...gitEnv };
    }
    return adapter.buildShellEnv(provider, secrets, gitEnv);
  }

  async closeRepository(repositoryId: string): Promise<void> {
    await Promise.all(
      [...this.sessions.values()]
        .filter((session) => session.repositoryId === repositoryId)
        .map(async (session) => {
          session.repositoryRebuilt = true;
          const teardown = this.teardownSession(session, 'repository-rebuilt');
          await Promise.all([
            teardown,
            this.publishExit(
              session,
              JSON.stringify({ type: 'exit', reason: 'repository_rebuilt' }),
            ),
          ]);
        }),
    );
  }

  private async openSession(req: TerminalOpenRequest): Promise<TerminalOpenResult> {
    const repositoryId =
      req.scope === 'repo'
        ? req.repositoryId
        : (
            await this.db.query.tasks.findFirst({
              where: eq(schema.tasks.id, req.taskId!),
              columns: { repositoryId: true },
            })
          )?.repositoryId;
    return withInteractiveCheckout(this.db, repositoryId, (check) =>
      this.openSessionInner(req, repositoryId, check),
    );
  }

  private async openSessionInner(
    req: TerminalOpenRequest,
    repositoryId: string | null | undefined,
    checkCheckout: () => Promise<void>,
  ): Promise<TerminalOpenResult> {
    const scope: 'task' | 'repo' = req.scope ?? 'task';
    const providerId = req.cliProviderId;

    let scopeId: string;
    let repoMount: DockerVolumeMount | null;
    let taskHasRepo = false;
    let mcpServers: McpServerSpec[];

    if (scope === 'repo') {
      const repositoryId = req.repositoryId;
      if (!repositoryId) return { ok: false, error: 'repositoryId required for repo terminal' };
      // resolveRepoMount also enforces ownership + readiness + non-local-path.
      repoMount = await resolveRepoMount(this.db, repositoryId, req.userId).catch(() => null);
      if (!repoMount) {
        return {
          ok: false,
          error: 'repository not available for terminal (not ready, not owned, or local-path)',
        };
      }
      mcpServers = buildDefaultMcpServers({
        repoPath: SANDBOX_WORKDIR,
        includeGit: await resolveRepoGitDirectory(this.db, repositoryId, req.userId),
      });
      scopeId = repositoryId;
    } else {
      const taskId = req.taskId;
      if (!taskId) return { ok: false, error: 'taskId required for task terminal' };
      const task = await this.db.query.tasks.findFirst({
        where: eq(schema.tasks.id, taskId),
      });
      if (!task) return { ok: false, error: 'task not found' };
      if (task.userId !== req.userId) return { ok: false, error: 'task not owned by user' };
      // Enabled on 'failed' (the worktree + runtime survive for recovery) — mirrors
      // the Editor tab. Only a definitive end (completed/cancelled) reaps the
      // worktree, so only those disable the shell.
      if (task.status === 'completed' || task.status === 'cancelled') {
        return { ok: false, error: `task is ${task.status} - terminal disabled` };
      }
      // Worktree-gated like the Editor tab: workflow/run_app shells, and those of a custom
      // type whose run list sets a worktree up, must wait until 01-worktree-setup has run.
      // Opening earlier would create the persistent tmux session in the repo root (wrong
      // branch) and it would never move to the worktree. 'skipped' counts as ready (run_app
      // may run from the repo root).
      if (
        task.type === 'workflow' ||
        task.type === 'run_app' ||
        pinnedTaskStepIds(task)?.includes('01-worktree-setup') === true
      ) {
        const wt = await this.db.query.taskSteps.findFirst({
          where: and(
            eq(schema.taskSteps.taskId, taskId),
            eq(schema.taskSteps.stepId, '01-worktree-setup'),
          ),
          columns: { status: true },
        });
        if (!wt || (wt.status !== 'done' && wt.status !== 'skipped')) {
          return { ok: false, error: 'task worktree not ready - terminal preparing' };
        }
      }
      repoMount = await resolveTaskRepoMount(this.db, taskId).catch(() => null);
      // A task terminal without a workspace is not a terminal, it is a bare `/haive/workdir` in
      // the image — `ensureShellContainer` treats the mount as optional and would happily open
      // one. The resolver returns null for exactly three states and none of them wants a shell:
      // the task is gone, its repository row is gone, or it was ANCHORED to a repository that has
      // since been deleted. A task deliberately created repo-less is NOT one of them — it
      // resolves to its scratch mount — so this refuses the torn state while leaving the repo-less
      // mode working.
      if (!repoMount) {
        return {
          ok: false,
          error: 'task has no workspace - its repository is no longer available',
        };
      }
      // The server targets the mounted root: both a repository and an fs-safe proof of a real
      // `.git` directory are required, as on cli-exec (a repo-less task also has a mount).
      mcpServers = await this.buildMcpServers(req.userId, taskId, {
        hasRepo: task.repositoryId != null,
        hasGitDirectory: await resolveRepoGitDirectory(this.db, task.repositoryId, req.userId),
      });
      taskHasRepo = task.repositoryId != null;
      scopeId = taskId;
    }

    const gitScope: GitEnvScope =
      scope === 'repo'
        ? { userId: req.userId, repositoryId: scopeId }
        : { userId: req.userId, taskId: scopeId };
    const providerEnv = await this.resolveProviderShellEnv(gitScope, providerId).catch((err) => {
      log.warn({ err, providerId }, 'resolveProviderShellEnv failed');
      return {};
    });

    // Task shells start in the git worktree (see the exec below); resolved here
    // as well so the container seed can mark that dir trusted before the first
    // attach renders claude's folder-trust dialog.
    const ptyWorkingDir =
      scope === 'task' ? await resolveTaskSandboxWorkdir(this.db, scopeId) : SANDBOX_WORKDIR;

    // A task shell is mounted at the repository ROOT and starts in the task's worktree, with the
    // mounts an agent sandbox gets: the repository's `.git` and the other worktrees read-only, and
    // an empty file over the worktree's own `.git`. The REPO shell keeps its writable `.git`:
    // committing and pushing from there is what it is for.
    const shellMounts =
      scope === 'task' ? await taskShellMounts(repoMount, ptyWorkingDir, taskHasRepo) : null;

    const ensureKey = terminalSessionKey(req.userId, scope, scopeId, providerId);
    let pending = this.ensureInFlight.get(ensureKey);
    if (!pending) {
      // A settled promise also signals an opener that joins after the cache miss.
      const building = Promise.withResolvers<void>();
      const result = ensureShellContainer({
        onBuilding: building.resolve,
        db: this.db,
        docker: this.docker,
        userId: req.userId,
        scope,
        scopeId,
        providerId,
        repoMount,
        nestedMounts: shellMounts?.mounts ?? [],
        masks: shellMounts?.masks,
        mountsIdentity: shellMounts?.identity,
        mcpServers,
        providerEnv,
        trustedWorkdirs: [SANDBOX_WORKDIR, ptyWorkingDir],
      }).finally(() => {
        this.ensureInFlight.delete(ensureKey);
      });
      pending = { result, building: building.promise };
      this.ensureInFlight.set(ensureKey, pending);
    }
    if (req.supportsBuildStatus === true) {
      const { correlationId } = req;
      const progress: TerminalOpenProgress = { status: 'building' };
      const notify = () => {
        void this.redis
          .publish(TERMINAL_REPLY_CHANNEL_PREFIX + correlationId, JSON.stringify(progress))
          .catch((err) =>
            log.warn({ ...safeErrorDetails(err), correlationId }, 'shell build notice failed'),
          );
      };
      void pending.building.then(() => {
        if (!this.pendingOpens.has(req)) return;
        notify();
        this.pendingOpens.set(req, setInterval(notify, BUILD_NOTICE_INTERVAL_MS));
      });
    }
    let ensured: EnsureShellContainerResult;
    try {
      ensured = await pending.result;
    } finally {
      clearInterval(this.pendingOpens.get(req));
    }

    // Give the idle reaper ownership before the checkout recheck or any attachment can fail.
    // Registry entry: worker writes container metadata only (HSETNX-style for
    // startedAt so reuses don't overwrite). API alone owns `refcount` via
    // HINCRBY +/-1 on WS attach/detach, and updates `lastSeenAt` on detach
    // so the reaper's idle clock starts when the last tab disconnects. The
    // worker does NOT touch refcount because openSession is called per-WS
    // and overwriting would clobber sibling tab counts.
    const now = Date.now();
    await this.redis.hset(ensureKey, {
      containerName: ensured.containerName,
      shell: ensured.shell,
      ...(ensured.gitCredMintedAt === undefined
        ? {}
        : {
            scope,
            scopeId,
            userId: req.userId,
            gitCredMintedAt: String(ensured.gitCredMintedAt),
          }),
    });
    await this.redis.hsetnx(ensureKey, 'startedAt', String(now));
    await this.redis.hsetnx(ensureKey, 'lastSeenAt', String(now));
    await this.redis.hsetnx(ensureKey, 'refcount', '0');

    await checkCheckout();

    // Each WS gets its own PTY exec, but the exec attaches to a single
    // long-lived tmux session ("haive-task") shared across all WSs against
    // the same container. That's what makes the bash session, env vars,
    // cwd, and pane buffer survive WS reconnects (tab switch, navigate
    // away and back, browser reload). Without tmux, every reconnect would
    // spawn a fresh `bash -l` and lose all in-shell state.
    //
    // `new-session -A -s haive-task` attaches if a session named
    // "haive-task" exists, else creates it. Two simultaneous WSs see the
    // same pane (mirror mode) — that's the standard tmux multi-client
    // behaviour and matches the project's "one shell per task" spec.
    //
    // tmux client (this exec) detaches cleanly on WS close (PTY end →
    // SIGHUP). The tmux server keeps running inside the container until
    // the container itself is reaped, giving the user the full grace
    // window to reconnect.
    const sessionId = randomUUID();
    // No -x/-y: let tmux size the pane from the controlling PTY. The xterm
    // sends a resize control frame on first connect (and on every window
    // resize), which the worker forwards to the docker exec PTY via
    // `ptyHandle.resize`; tmux picks up the new size through SIGWINCH.
    // Hard-coding -x/-y instead leaves the pane stuck at that size and the
    // rest of the xterm renders the empty background pattern.
    const tmuxCommand = ['tmux', 'new-session', '-A', '-s', TMUX_SESSION, ensured.shell, '-l'];
    // tmux server inherits env from the docker-exec that starts it. On
    // first attach this list seeds the server; later reconnects attach to
    // the existing server and inherit its original env (so provider env
    // changes mid-task don't propagate until container reap). HOME is
    // left to the container default.
    const execEnv = ['TERM=xterm-256color'];
    for (const [k, v] of Object.entries(providerEnv)) {
      if (k === 'HOME' || k === 'TERM') continue;
      if (typeof v !== 'string') continue;
      execEnv.push(`${k}=${v}`);
    }
    // Task shells start in the git worktree (the branch the workflow is editing),
    // not the repo root — mirrors the CLI agents' cwd (dag-executor) so the shell,
    // git, and the agent all act on the same working copy. The repo root is still
    // mounted, only the cwd is the worktree — where git does NOT work: the gitfile names an
    // absolute host path under the repos volume that exists in no container, so git there fails
    // whatever is mounted. Falls back to the repo root when there's no worktree (skipped
    // 01-worktree-setup). Repo-scope shells stay at the repo root.
    const endTurn = await this.containerTurn(ensured.containerId);
    let workdirMismatch: TerminalWorkdirMismatch | undefined;
    let attachedAt: number;
    let ptyHandle: Docker.Exec;
    let ptyStream: Duplex;
    try {
      // Read again inside the turn: the container ensure above can take minutes, and a Retry may
      // move the task's workspace meanwhile.
      const workdir =
        scope === 'task' ? await resolveTaskSandboxWorkdir(this.db, scopeId) : ptyWorkingDir;
      // A reused container, or one seeded for another dir, has never trusted this one.
      if (ensured.cliName && (!ensured.created || workdir !== ptyWorkingDir)) {
        await seedShellTrust(this.docker, ensured.containerId, ensured.cliName, [workdir]).catch(
          (err) => log.warn({ err, workdir }, 'shell trust seed failed'),
        );
      }
      workdirMismatch =
        scope === 'task'
          ? await this.probeWorkdirMismatch(ensured.containerId, workdir)
          : undefined;
      await checkCheckout();
      attachedAt = ++this.turnSeq;
      ptyHandle = await this.docker.getContainer(ensured.containerId).exec({
        Cmd: tmuxCommand,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        WorkingDir: workdir,
        Env: execEnv,
      });
      ptyStream = (await ptyHandle.start({
        hijack: true,
        stdin: true,
        Tty: true,
      })) as Duplex;
    } finally {
      endTurn();
    }

    const inChannel = `${TERMINAL_IN_CHANNEL_PREFIX}${sessionId}`;
    const ctlChannel = `${TERMINAL_CTL_CHANNEL_PREFIX}${sessionId}`;
    const outChannel = `${TERMINAL_OUT_CHANNEL_PREFIX}${sessionId}`;

    const session: SessionState = {
      sessionId,
      repositoryId,
      userId: req.userId,
      scope,
      scopeId,
      providerId,
      containerId: ensured.containerId,
      shell: ensured.shell,
      attachedAt,
      ptyHandle,
      ptyStream,
      inChannel,
      ctlChannel,
      outChannel,
    };
    this.sessions.set(sessionId, session);

    // Pipe PTY output -> out channel. Tty:true gives a raw stream (no
    // multiplexing header) so chunks pass straight through.
    ptyStream.setEncoding('utf8').on('data', (text: string) => {
      void this.redis.publish(outChannel, text);
    });
    ptyStream.on('end', () => {
      // Revocation owns its exit reason; a late PTY end must not overwrite it.
      if (session.providerDisabled || session.repositoryRebuilt) return;
      const restarted = (this.restartedAt.get(session.containerId) ?? -1) > session.attachedAt;
      const exit = JSON.stringify(
        restarted ? { type: 'exit', reason: 'restart' } : { type: 'exit' },
      );
      void this.publishExit(session, exit).catch(() => undefined);
      void this.teardownSession(session, 'pty-end').catch(() => undefined);
    });
    ptyStream.on('error', (err) => {
      log.warn({ err, sessionId }, 'pty stream error');
    });

    try {
      // A close-provider handled while the ensure above ran (it may build an image) found no
      // session to close. The session is registered now, so a later close finds it; this read
      // catches an earlier one, since the api publishes only after its commit. The registry
      // entry above is written first so the reaper still removes a container refused here.
      const provider = await this.db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, providerId),
        columns: { enabled: true },
      });
      if (!provider?.enabled || session.providerDisabled) throw new TerminalProviderDisabledError();
      // A close that ran during the read has already unsubscribed; subscribing now would leak.
      if (!this.sessions.has(sessionId)) throw new Error('the shell ended while it was opening');
      await this.subscriber.subscribe(inChannel, ctlChannel);
      await checkCheckout();
    } catch (err) {
      await this.teardownSession(session, 'open-failed').catch(() => undefined);
      throw err;
    }

    return {
      ok: true,
      sessionId,
      containerName: ensured.containerName,
      shell: ensured.shell,
      ...(workdirMismatch ? { workdirMismatch } : {}),
    };
  }

  /** Waits for this container's turn and returns the call that ends it. */
  private async containerTurn(container: string): Promise<() => void> {
    const previous = this.containerTurns.get(container) ?? Promise.resolve();
    let end!: () => void;
    const turn = previous.then(() => new Promise<void>((resolve) => (end = resolve)));
    this.containerTurns.set(container, turn);
    await previous;
    await Promise.resolve();
    return () => {
      end();
      if (this.containerTurns.get(container) === turn) this.containerTurns.delete(container);
    };
  }

  /** The tmux session outlives a reconnect, so it keeps the directory it started in. A missing
   *  session or a failed probe is no mismatch: there is nothing live to be stale. */
  private async probeWorkdirMismatch(
    containerName: string,
    expected: string,
  ): Promise<TerminalWorkdirMismatch | undefined> {
    const probe = await this.runInContainer(containerName, [
      'tmux',
      'display-message',
      '-p',
      '-t',
      TMUX_SESSION,
      '#{session_path}',
    ]).catch((err) => {
      log.warn({ err, containerName }, 'session path probe failed');
      return null;
    });
    if (!probe || probe.exitCode !== 0) return undefined;
    const sessionPath = probe.output.trim();
    return sessionPath !== '' && sessionPath !== expected ? { sessionPath, expected } : undefined;
  }

  private async runInContainer(
    containerName: string,
    cmd: string[],
  ): Promise<{ exitCode: number; output: string }> {
    const exec = await this.docker.getContainer(containerName).exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
    });
    const stream = (await exec.start({ hijack: true, stdin: false, Tty: true })) as Duplex;
    let output = '';
    stream.setEncoding('utf8').on('data', (text: string) => {
      output += text;
    });
    await new Promise<void>((resolve, reject) => {
      stream.on('end', () => resolve());
      stream.on('error', (err) => reject(err));
    });
    const info = await exec.inspect();
    return { exitCode: info.ExitCode ?? -1, output };
  }

  private async publishExit(session: SessionState, exit: string): Promise<void> {
    await this.redis
      .set(
        `${TERMINAL_EXIT_KEY_PREFIX}${session.sessionId}`,
        exit,
        'EX',
        TERMINAL_EXIT_KEY_TTL_SECONDS,
      )
      .catch(() => undefined);
    await this.redis.publish(session.outChannel, exit);
  }

  private async teardownSession(session: SessionState, reason: string): Promise<void> {
    if (!this.sessions.has(session.sessionId)) return;
    this.sessions.delete(session.sessionId);
    log.info(
      { sessionId: session.sessionId, containerId: session.containerId, reason },
      'tearing down terminal session',
    );
    try {
      session.ptyStream.end();
      session.ptyStream.destroy();
    } catch {
      /* ignore */
    }
    await this.subscriber.unsubscribe(session.inChannel, session.ctlChannel).catch(() => undefined);
    // Container stays alive for the reaper. Refcount/lastSeenAt are managed
    // by the API on WS close, not here, since one container can have many
    // PTY sessions (browser-tab fan-out).
  }
}

function parseRequest(raw: string): TerminalRequest | null {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (obj.op === 'open' && obj.correlationId && obj.userId && obj.cliProviderId) {
      const scope = obj.scope ?? 'task';
      if (scope === 'repo' && obj.repositoryId) return obj as unknown as TerminalRequest;
      if (scope === 'task' && obj.taskId) return obj as unknown as TerminalRequest;
      return null;
    }
    if (
      obj.op === 'close-provider' &&
      typeof obj.userId === 'string' &&
      obj.userId.length > 0 &&
      typeof obj.cliProviderId === 'string' &&
      obj.cliProviderId.length > 0
    ) {
      return obj as unknown as TerminalRequest;
    }
    if (obj.op === 'close' && obj.sessionId) {
      return obj as unknown as TerminalRequest;
    }
    return null;
  } catch {
    return null;
  }
}

function parseControlFrame(raw: string): TerminalControlFrame | null {
  try {
    const obj = JSON.parse(raw) as Partial<TerminalControlFrame>;
    if (obj.type === 'probe_workdir') return { type: 'probe_workdir' };
    if (obj.type === 'restart_shell' && typeof (obj as { userId?: unknown }).userId === 'string') {
      return obj as TerminalControlFrame;
    }
    if (
      obj.type === 'resize' &&
      typeof (obj as { cols?: unknown }).cols === 'number' &&
      typeof (obj as { rows?: unknown }).rows === 'number'
    ) {
      return obj as TerminalControlFrame;
    }
    return null;
  } catch {
    return null;
  }
}

async function defaultBuildMcpServers(
  _userId: string,
  _taskId: string,
  gates: { hasRepo: boolean; hasGitDirectory: boolean },
): Promise<McpServerSpec[]> {
  // Default server set keyed off the sandbox workdir. Production wiring can
  // swap in a richer builder via TerminalSessionManager options to honour
  // user MCP settings + repo bundle servers.
  //
  // `git` needs a repository with a real `.git` directory at the mounted root, while
  // `filesystem` also serves a repo-less task's real, writable scratch directory.
  return buildDefaultMcpServers({
    repoPath: SANDBOX_WORKDIR,
    includeGit: gates.hasRepo && gates.hasGitDirectory,
  });
}
