import { withCodexAuthEffect } from '../sandbox/codex-auth-effect.js';
import { RunnerCollisionError } from '../sandbox/runner-probe.js';
import {
  CHECKOUT_IDENTITY_LABEL,
  checkoutIdentity,
  checkoutMountMatches,
} from '../sandbox/checkout-identity.js';
import { SHELL_MOUNTS_LABEL, mountMaskFiles } from '../sandbox/runner-mounts.js';
import { eq } from 'drizzle-orm';
import Docker from 'dockerode';
import { schema, type Database } from '@haive/database';
import {
  buildMcpAddArgv,
  buildMcpConfigForCli,
  managedMcpServerNames,
  resolveStdioMcpServers,
  serversToJsonObject,
  type McpServerSpec,
} from '../sandbox/mcp-config.js';
import { internalApiUrl } from '../sandbox/mcp-surface.js';
import { resolveCliAuthMounts } from '../sandbox/cli-auth-volume.js';
import {
  defaultDockerRunner,
  tmpfsExecOptions,
  type DockerVolumeMount,
} from '../sandbox/docker-runner.js';
import {
  USER_SETTINGS_READER,
  USER_SETTINGS_WRITER,
  withGeminiSettingsLock,
  MALFORMED_SETTINGS_EXIT,
} from '../sandbox/gemini-settings.js';
import { imageCarriesGitMcp } from '../sandbox/git-mcp-pin.js';
import { resolveSandboxImageTag } from '../queues/cli-exec-queue.js';
import {
  SANDBOX_USER,
  SANDBOX_USER_HOME,
  SANDBOX_WORKDIR,
  expandPrivateCopies,
  type SandboxExtraFile,
} from '../sandbox/sandbox-runner.js';
import { SANDBOX_GID, SANDBOX_UID } from '../sandbox/sandbox-identity.js';
import { usesPrivateAuthCopy } from '../sandbox/task-auth-volume.js';
import { loginRefusal, usableLoginMounts, watchLogin } from '../sandbox/login-destinations.js';
import {
  CONTAINER_FAMILY,
  INSTALL_LABEL,
  RUNNER_SUBPATH_LABEL,
  installId,
  containerPrefix,
  getCliProviderMetadata,
  logger,
  networkName,
  signRepoGitCredToken,
} from '@haive/shared';
import {
  PROJECT_STATE_JOURNAL_TEMP_PREFIX,
  PROJECT_STATE_JOURNAL_DIR,
} from '@haive/shared/project-state';
import { isHaiveOwnedMcpName } from '@haive/shared/stats';
import type { CliProviderRecord } from '../cli-adapters/types.js';
import { shellQuote } from '../sandbox/shell-quote.js';
import { terminalMcpTomlScript } from './terminal-mcp-toml.js';
import { TerminalProviderDisabledError } from './provider-disabled-error.js';

const log = logger.child({ module: 'terminal-container' });

/** claude's user-scope config: its first-run state, and under `mcpServers` the servers it offers in
 *  every directory. It is in the container's own home, outside every login mount. */
const CLAUDE_USER_CONFIG_PATH = `${SANDBOX_USER_HOME}/.claude.json`;

/** In-container path + source of the git credential helper used by repo-scope
 *  terminals. Dependency-free Node ESM. On `get`, it POSTs the repo-scoped
 *  token (the file at GIT_CRED_TOKEN_PATH) to the API and emits the username/password git asks for. Holds no secret itself; on
 *  any failure it emits nothing and git falls through to manual auth. */
// Under the sandbox user's home (node-writable). NOT under /haive — Docker
// creates /haive as root for the workdir mount, so a `node`-user write there is
// denied.
export const GIT_CRED_HELPER_PATH = `${SANDBOX_USER_HOME}/.haive-git-credential-helper.mjs`;
export const GIT_CRED_TOKEN_PATH = `${SANDBOX_USER_HOME}/.haive-git-credential-token`;
export const GIT_CRED_HELPER_JS = String.raw`import fs from 'node:fs';
import http from 'node:http';

const op = process.argv[2] || '';
if (op !== 'get') process.exit(0);

const endpoint = process.env.HAIVE_GIT_CRED_URL || '';
let token = '';
try { token = fs.readFileSync(${JSON.stringify(GIT_CRED_TOKEN_PATH)}, 'utf8').trim(); } catch (e) {}
if (!endpoint || !token) process.exit(0);

// Forward the credential challenge, never an origin inferred by the container.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 8192) process.exit(0);
}
const target = {};
for (const line of input.split('\n')) {
  const at = line.indexOf('=');
  if (at > 0 && ['protocol', 'host'].includes(line.slice(0, at))) target[line.slice(0, at)] = line.slice(at + 1);
}

function done() { process.exit(0); }

try {
  const u = new URL(endpoint);
  const data = Buffer.from(JSON.stringify(target));
  const req = http.request(
    {
      method: 'POST',
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Content-Length': data.length,
      },
    },
    (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const j = JSON.parse(buf);
            if (j.username) process.stdout.write('username=' + j.username + '\n');
            if (j.password) process.stdout.write('password=' + j.password + '\n');
          } catch (e) {}
        }
        done();
      });
    },
  );
  req.on('error', done);
  req.write(data);
  req.end();
} catch (e) {
  done();
}
`;

/** Container name format:
 *    task: `haive-shell-{taskIdShort}-{providerIdShort}-{userIdShort}`
 *    repo: `haive-shell-repo-{repoIdShort}-{providerIdShort}-{userIdShort}`
 *  The name is only a lookup key. Verify the full labels before acting by ID. */
export function buildShellContainerName(
  userId: string,
  scope: 'task' | 'repo',
  scopeId: string,
  providerId: string,
): string {
  const infix = scope === 'repo' ? 'repo-' : '';
  return `${containerPrefix(CONTAINER_FAMILY.shell)}${infix}${scopeId.slice(0, 8)}-${providerId.slice(0, 8)}-${userId.slice(0, 8)}`;
}

export interface EnsureShellContainerOpts {
  db: Database;
  docker: Docker;
  userId: string;
  /** Session scope. Task shells compose a per-task image; repo shells use the
   *  plain per-provider image (no task to compose against). */
  scope: 'task' | 'repo';
  /** taskId for task scope, repositoryId for repo scope. */
  scopeId: string;
  providerId: string;
  /** Repo workdir mount (host path -> /haive/workdir or named-volume subpath
   *  for uploaded/cloned repos). Same DockerVolumeMount shape cli-exec-queue
   *  uses. May be null when a task has no associated repository (rare; we
   *  still spawn the container with no repo mount in that case). */
  repoMount: DockerVolumeMount | null;
  /** Extra mounts nested under the workdir. A TASK shell is mounted at the repository ROOT, so
   *  this carries the mounts that match the agent sandbox (`containerRepoBoundary`) and its own
   *  writable worktree; a REPO shell passes none, because committing and pushing from there is what
   *  it is for. */
  nestedMounts?: DockerVolumeMount[];
  /** Container paths to cover with an empty read-only file. */
  masks?: SandboxExtraFile[];
  /** Stamped as `SHELL_MOUNTS_LABEL`; a container with another value is replaced. */
  mountsIdentity?: string;
  /** MCP servers configured for this user/task, put into the CLI's own config before the first
   *  attach (see writeMcpConfigInto). */
  mcpServers: McpServerSpec[];
  /** Directories the interactive shell can start in (repo root + task
   *  worktree). Seeded as trusted for claude-family CLIs so a fresh container
   *  doesn't re-ask the folder-trust question every reconnect. */
  trustedWorkdirs?: string[];
  /** Extra env vars (provider envVars + decrypted secrets + git identity)
   *  baked into the container at create time so interactive `claude` /
   *  `codex` invocations in the shell see the same env the orchestrator
   *  uses. Skipped when the container is reused — old env stays. Keys
   *  reserved by the runtime (HOME, TERM) are dropped to keep them stable. */
  providerEnv?: Record<string, string>;
}

const RESERVED_ENV_KEYS = new Set(['HOME', 'TERM']);

export type ShellOwner = Pick<
  EnsureShellContainerOpts,
  'scope' | 'scopeId' | 'userId' | 'providerId'
>;

/** Read the immutable ID and all three owners together, including on stopped shells. */
export async function inspectOwnedShell(docker: Docker, name: string, owner: ShellOwner) {
  const info = await docker.getContainer(name).inspect();
  const labels = info.Config.Labels;
  const scopeLabel = owner.scope === 'repo' ? 'haive.repository.id' : 'haive.task.id';
  if (
    !info.Id ||
    labels?.[scopeLabel] !== owner.scopeId ||
    labels['haive.user.id'] !== owner.userId ||
    labels['haive.provider.id'] !== owner.providerId
  )
    throw new RunnerCollisionError(name);
  return info;
}

export interface EnsureShellContainerResult {
  containerId: string;
  containerName: string;
  /** True when the container was just created. False when an existing
   *  container was reused (warm shell session within the grace window). */
  created: boolean;
  shell: 'bash' | 'sh';
  imageTag: string;
  cliName: CliProviderRecord['name'];
  /** When this call wrote a git credential token file; unset when it wrote none. */
  gitCredMintedAt?: number;
}

/** Ensure the per-(user, task, provider) shell container exists and is
 *  running. Idempotent: a second call within the session lifetime reuses
 *  the existing container so reconnects within the 2-minute grace window
 *  hit a warm shell with files preserved. */
export async function ensureShellContainer(
  opts: EnsureShellContainerOpts,
): Promise<EnsureShellContainerResult> {
  const {
    db,
    docker,
    userId,
    scope,
    scopeId,
    providerId,
    repoMount,
    mcpServers,
    providerEnv,
    trustedWorkdirs,
  } = opts;

  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, providerId),
  });
  if (!provider) throw new Error(`cli provider ${providerId} not found`);
  if (provider.userId !== userId) throw new Error('cli provider does not belong to user');
  if (!provider.enabled) {
    throw new TerminalProviderDisabledError();
  }
  return withCodexAuthEffect(db, provider, async () => {
    const storedMounts = resolveCliAuthMounts(
      {
        userId: provider.userId,
        providerId: provider.id,
        providerName: provider.name,
        authMode: provider.authMode,
        isolateAuth: provider.isolateAuth,
      },
      { writable: true },
    );
    // Read before the check: a login can replace a volume until a container holds it.
    const replaced = await watchLogin(db, provider, storedMounts);
    // Keep the destination refusal before any container is reused or made.
    const refusal = await loginRefusal(db, provider);
    if (refusal) throw new Error(refusal);

    // Resolve the same composed sandbox image cli-exec-queue uses so the
    // terminal sees the same toolchain (CLI binary + ripgrep + uv + env-template
    // packages) the orchestrator does. May trigger a build on first use.
    const imageTag = await resolveSandboxImageTag(db, scope === 'task' ? scopeId : null, {
      id: provider.id,
      userId: provider.userId,
      name: provider.name,
      cliVersion: provider.cliVersion,
      sandboxDockerfileExtra: provider.sandboxDockerfileExtra,
    });
    if (!imageTag) {
      throw new Error(`no sandbox image available for provider ${provider.name}`);
    }

    const containerName = buildShellContainerName(userId, scope, scopeId, providerId);
    const gitCredSecret = process.env.CONFIG_ENCRYPTION_KEY;

    // Grok rotates single-use refresh tokens; Amp's credential behavior is unmeasured.
    // Neither shell gets the stored login, even read-only or as a private copy.
    // Other api_key rows still withhold logins made for elsewhere.
    const withoutStoredLogin = provider.name === 'grok' || provider.name === 'amp';
    const authMounts: DockerVolumeMount[] = withoutStoredLogin
      ? storedMounts.map((mount) => ({
          ...mount,
          source: '',
          readOnly: false,
          tmpfs: true,
          tmpfsExec: { uid: SANDBOX_UID, gid: SANDBOX_GID },
        }))
      : await usableLoginMounts(db, provider, storedMounts);
    const withheld = new Set(
      storedMounts.filter((m, i) => authMounts[i] !== m).map((m) => m.source),
    );

    const mountsWithheld = (info: Docker.ContainerInspectInfo) =>
      withoutStoredLogin
        ? info.Mounts.some(
            (m) =>
              m.Type === 'volume' && storedMounts.some((stored) => stored.target === m.Destination),
          )
        : withheld.size > 0 && info.Mounts.some((m) => withheld.has(m.Name!));

    // Reuse an existing container when one is still alive — covers the
    // "navigate away then back within 2 min" path described in the plan.
    const identity = repoMount?.subpath ? await checkoutIdentity(repoMount.subpath) : null;
    const hasTheseMounts = (info: Docker.ContainerInspectInfo) =>
      !opts.mountsIdentity || info.Config.Labels?.[SHELL_MOUNTS_LABEL] === opts.mountsIdentity;
    try {
      const inspect = await inspectOwnedShell(docker, containerName, opts);
      const containerId = inspect.Id;
      const existing = docker.getContainer(containerId);
      if (
        mountsWithheld(inspect) ||
        (identity &&
          !(await checkoutMountMatches(
            repoMount!.subpath!,
            inspect.Config.Labels?.[CHECKOUT_IDENTITY_LABEL],
            identity,
          )))
      ) {
        if (inspect.State.Running) await existing.stop({ t: 10 });
        await existing.remove({ force: false });
        try {
          await existing.inspect();
          throw new Error('Old shell remains after removal');
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
      } else if (inspect.State.Running && hasTheseMounts(inspect)) {
        const shell = await detectShell(docker, containerId);
        // A container that has been alive since before a tmux setting changed never
        // re-reads the conf, so push the settings at the live server too. Best-effort.
        await applyTmuxSettings(docker, containerId).catch((err) => {
          log.warn({ err, containerName }, 'tmux settings not applied to reused container');
        });
        // A reused container's token may be near expiry and its helper may predate the token file.
        const gitCredMintedAt =
          scope === 'repo' && gitCredSecret
            ? await provisionGitCredential(
                docker,
                containerId,
                scopeId,
                userId,
                gitCredSecret,
                'reuse',
              )
            : undefined;
        log.info({ containerName, scope, scopeId, providerId }, 'reusing existing shell container');
        return {
          containerName,
          containerId,
          created: false,
          shell,
          imageTag,
          cliName: provider.name,
          gitCredMintedAt,
        };
      } else {
        // Container exists but isn't running, or has other mounts. Remove it and recreate cleanly.
        if (inspect.State.Running) {
          log.info({ containerName }, 'shell container was created with other mounts; recreating');
        }
        await existing.remove({ force: true }).catch(() => undefined);
      }
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }

    const privateCopy = usesPrivateAuthCopy(provider.name);
    const auth = expandPrivateCopies(
      privateCopy
        ? authMounts.map((m) => (m.tmpfs ? m : { ...m, privateCopy: true as const }))
        : authMounts,
    );
    const binds: string[] = [];
    const tmpfs: Record<string, string> = {};
    for (const m of auth.mounts) {
      if (m.tmpfsExec) tmpfs[m.target] = tmpfsExecOptions(m.tmpfsExec);
      else binds.push(`${m.source}:${m.target}${m.readOnly ? ':ro' : ''}`);
    }
    // Subpath volume mounts use the modern Mounts API (Binds doesn't support
    // VolumeOptions.Subpath). Plain bind/named-volume mounts go via Binds for
    // parity with login-container.ts.
    const mounts: Array<{
      Type: 'volume' | 'bind';
      Source: string;
      Target: string;
      ReadOnly?: boolean;
      VolumeOptions?: { Subpath?: string; NoCopy?: boolean };
    }> = [];
    const maskMounts = await mountMaskFiles(containerName, opts.masks ?? []);
    const nestedMounts = [...(opts.nestedMounts ?? []), ...maskMounts];
    // Nested first: docker refuses two mounts on one target, and a nested read-only entry has to
    // survive beside the repo mount it sits inside rather than replacing it.
    for (const nested of nestedMounts) {
      if (!nested.subpath) continue;
      mounts.push({
        Type: 'volume',
        Source: nested.source,
        Target: nested.target,
        ReadOnly: nested.readOnly ?? false,
        VolumeOptions: { Subpath: nested.subpath, NoCopy: true },
      });
    }
    if (repoMount) {
      if (repoMount.subpath) {
        mounts.push({
          Type: 'volume',
          Source: repoMount.source,
          Target: repoMount.target,
          ReadOnly: repoMount.readOnly ?? false,
          // `NoCopy` for the same reason `buildMountArgs` sets `volume-nocopy=true` — read its
          // header. Docker SEEDS an empty volume subpath from the image directory at the same
          // target and copies that directory's OWNERSHIP onto it, so a scratch workspace chowned
          // to 1000:1000 comes back root:root and the terminal's own user cannot write its CWD.
          // Only reachable since a repo-less task started getting a mount here, and only while the
          // workspace is still empty — which is exactly when someone opens a recovery terminal.
          // Inert for a repository, whose tree is never empty.
          VolumeOptions: { Subpath: repoMount.subpath, NoCopy: true },
        });
      } else {
        const suffix = repoMount.readOnly ? ':ro' : '';
        binds.push(`${repoMount.source}:${repoMount.target}${suffix}`);
      }
    }

    // sleep infinity keeps PID 1 alive forever; attached sessions are
    // independent. PID 1 receives SIGTERM on `docker rm -f` so reaping is clean.
    // dockerode's HostConfig.Mounts type insists on NoCopy/Labels/DriverConfig
    // being required; the daemon accepts partial values, so cast to bypass the
    // overspec'd .d.ts.
    const hostConfig: Record<string, unknown> = {
      AutoRemove: false,
      Binds: binds,
    };
    if (mounts.length > 0) hostConfig.Mounts = mounts;
    if (Object.keys(tmpfs).length > 0) hostConfig.Tmpfs = tmpfs;
    // Declare a UTF-8 locale. The sandbox image defaults to POSIX/C, under which
    // interactive TUIs (Claude Code, etc.) detect "no Unicode" and fall back to
    // ASCII glyphs that render as `_` for box-drawing/spinner/bullet characters.
    // C.UTF-8 ships in the node:bookworm base (see `locale -a`).
    const envList = [
      `HOME=${SANDBOX_USER_HOME}`,
      'TERM=xterm-256color',
      'LANG=C.UTF-8',
      'LC_ALL=C.UTF-8',
    ];
    if (providerEnv) {
      for (const [k, v] of Object.entries(providerEnv)) {
        if (RESERVED_ENV_KEYS.has(k)) continue;
        if (typeof v !== 'string') continue;
        envList.push(`${k}=${v}`);
      }
    }
    // Repo-scope shells get an on-demand git credential helper: a signed,
    // repo-scoped token (no DB creds) the in-container helper exchanges with the
    // API for the repo's bound push credential, so `git push` works without ever
    // persisting the secret in the container. Task shells skip this (the workflow
    // pushes server-side). The token is written to a file once the container
    // runs: an env var cannot change, and the token expires.
    if (scope === 'repo' && gitCredSecret) {
      const apiBase = internalApiUrl();
      envList.push(`HAIVE_GIT_CRED_URL=${apiBase}/internal/git-credential`);
    }
    let shellContainer: Docker.Container;
    try {
      shellContainer = await docker.createContainer({
        Image: imageTag,
        name: containerName,
        Cmd: ['sleep', 'infinity'],
        Tty: false,
        User: SANDBOX_USER,
        WorkingDir: SANDBOX_WORKDIR,
        Env: envList,
        HostConfig: hostConfig as never,
        Labels: {
          ...(identity
            ? { [CHECKOUT_IDENTITY_LABEL]: identity, [RUNNER_SUBPATH_LABEL]: repoMount!.subpath! }
            : {}),
          [INSTALL_LABEL]: installId(),
          ...(opts.mountsIdentity ? { [SHELL_MOUNTS_LABEL]: opts.mountsIdentity } : {}),
          'haive.role': 'terminal-shell',
          'haive.scope': scope,
          'haive.user.id': userId,
          'haive.provider.id': providerId,
          ...(scope === 'repo' ? { 'haive.repository.id': scopeId } : { 'haive.task.id': scopeId }),
        },
      });
    } catch (err) {
      // Race: a sibling open (React StrictMode double-mount, or two tabs
      // hitting the same WS at once) won the create call. Fall back to the
      // existing container if it's running. We can't trust the inspect we did
      // above because the create happened in the gap.
      if (isConflictError(err)) {
        const sibling = await inspectOwnedShell(docker, containerName, opts);
        if (
          sibling.State.Running &&
          (!withoutStoredLogin || !mountsWithheld(sibling)) &&
          hasTheseMounts(sibling) &&
          (!identity ||
            (await checkoutMountMatches(
              repoMount!.subpath!,
              sibling.Config.Labels?.[CHECKOUT_IDENTITY_LABEL],
              identity,
            )))
        ) {
          const containerId = sibling.Id;
          const shell = await detectShell(docker, containerId);
          log.info(
            { containerName, scope, scopeId, providerId },
            'reusing concurrently-created shell container',
          );
          return {
            containerName,
            containerId,
            created: false,
            shell,
            imageTag,
            cliName: provider.name,
          };
        }
      }
      throw err;
    }
    const containerId = shellContainer.id;
    // The container holds its volumes now; the image build above gave a login time to replace one.
    const late = await replaced?.(authMounts);
    if (late) {
      await shellContainer.remove({ force: true }).catch(() => undefined);
      throw new Error(late);
    }
    await shellContainer.start().catch((err) => {
      if (!isAlreadyRunningError(err)) throw err;
    });

    if (auth.seed) {
      try {
        // Root: an old login volume can hold root-owned files. The auth chown below hands the copy on.
        const code = await execDrain(docker, containerId, ['sh', '-c', auth.seed], '0:0');
        if (code !== 0) throw new Error(`copy exited ${code}`);
      } catch (err) {
        await shellContainer.remove({ force: true }).catch((removeErr) => {
          log.warn({ err: removeErr, containerName }, 'half-filled shell container not removed');
        });
        throw new Error('The CLI login could not be copied into the terminal.', { cause: err });
      }
    }

    // Chown the workdir mount to the sandbox user. The named haive_repos
    // volume can have root-owned files (clone/ingest steps run as root) which
    // makes the workdir unwritable for `node` (uid 1000) — surfaces as
    // "Permission denied" the first time a user tries to edit a file from the
    // shell. One-shot fix per fresh spawn; reused containers skip it.
    if (repoMount) {
      const readOnlyNested = nestedMounts.filter((m) => m.readOnly).map((m) => m.target);
      const isUnder = (path: string, parent: string) => path.startsWith(`${parent}/`);
      // A writable mount inside a read-only one is pruned with its parent, so it gets its own pass.
      const prunedWritable = nestedMounts
        .filter((m) => !m.readOnly && readOnlyNested.some((ro) => isUnder(m.target, ro)))
        .map((m) => m.target);
      for (const target of [repoMount.target, ...prunedWritable]) {
        const skip = readOnlyNested.filter((ro) => isUnder(ro, target));
        // The terminal keeps .haive-data writable, but only the worker owns its private journal.
        if (
          target === repoMount.target &&
          (!repoMount.subpath || repoMount.subpath.split('/').length === 2)
        ) {
          skip.push(
            `${target}/${PROJECT_STATE_JOURNAL_DIR}`,
            `${target}/${PROJECT_STATE_JOURNAL_TEMP_PREFIX}*`,
          );
        }
        await chownWorkdir(docker, containerId, target, skip).catch((err) => {
          log.warn({ err, containerName, target }, 'workdir chown failed — writes may be denied');
        });
      }
    }

    // Chown auth mount roots (e.g. ~/.claude, ~/.config/claude) to the
    // sandbox user. User auth volumes created before the sandbox-image
    // started pre-creating /home/node/.claude with node:node can have a
    // root-owned mount root, which makes claude unable to mkdir
    // ~/.claude/session-env (or any sibling). Idempotent; runs only on
    // fresh container spawn.
    for (const m of authMounts) {
      await chownWorkdir(docker, containerId, m.target).catch((err) => {
        log.warn(
          { err, containerName, target: m.target },
          'auth mount chown failed — claude may hit Permission denied',
        );
      });
    }

    await seedClaudeInteractiveState(docker, containerId, provider.name, [
      ...(repoMount ? [repoMount.target] : []),
      ...(trustedWorkdirs ?? []),
    ]).catch((err) => {
      log.warn({ err, containerName }, 'claude first-run seed failed — terminal may ask to log in');
    });

    // Best-effort MCP injection: if it fails, the user can still use the
    // shell — only CLI commands that need MCP would be affected.
    // An image built before the git MCP layer existed has no server tree; declaring it there only
    // shows the user a failed server. The inspect is skipped when no git server is offered.
    const hasGit = mcpServers.some((s) => s.name === 'git');
    const gitDeclared = !hasGit || (await imageCarriesGitMcp(imageTag, defaultDockerRunner));
    if (!gitDeclared)
      log.warn(
        { containerName, imageTag },
        'sandbox image carries no baked git MCP server, so it is not declared',
      );
    const servers = gitDeclared ? mcpServers : mcpServers.filter((s) => s.name !== 'git');
    await writeMcpConfigInto(
      docker,
      containerId,
      provider.name,
      servers,
      scope === 'task' ? scopeId : undefined,
    ).catch((err) => {
      log.warn({ err, containerName }, 'failed to write mcp config into shell container');
    });

    // Written before the first attach so the tmux server reads the conf when it starts.
    await applyTmuxSettings(docker, containerId).catch((err) => {
      log.warn(
        { err, containerName },
        'failed to apply tmux settings — wheel scrollback and clipboard may not work',
      );
    });

    // Repo-scope: dual-home onto the internal sandbox network so the git
    // credential helper can reach the API, then install the helper + git config
    // and its token. Best-effort — on failure `git push` just falls back to manual auth.
    let gitCredMintedAt: number | undefined;
    if (scope === 'repo' && gitCredSecret) {
      await connectSandboxNetwork(docker, containerId).catch((err) => {
        log.warn(
          { err, containerName },
          'sandbox network connect failed — git push helper unreachable',
        );
      });
      gitCredMintedAt = await provisionGitCredential(
        docker,
        containerId,
        scopeId,
        userId,
        gitCredSecret,
        'create',
      );
    }

    const shell = await detectShell(docker, containerId);
    log.info(
      { containerName, scope, scopeId, providerId, imageTag, shell },
      'spawned shell container',
    );
    return {
      containerName,
      containerId,
      created: true,
      shell,
      imageTag,
      cliName: provider.name,
      gitCredMintedAt,
    };
  });
}

/** Force-remove the container if it exists. Safe to call concurrently with
 *  open exec sessions — Docker tears down child execs when the parent goes
 *  away. The reaper and task-end teardown both call this. */
export async function removeShellContainer(
  docker: Docker,
  containerName: string,
  owner: ShellOwner,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const info = await inspectOwnedShell(docker, containerName, owner);
    signal?.throwIfAborted();
    await docker.getContainer(info.Id).remove({ force: true });
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
}

/** Probe the container for `bash`. Falls back to `sh` (always present in
 *  Alpine and Debian/Ubuntu base images). */
async function detectShell(docker: Docker, containerName: string): Promise<'bash' | 'sh'> {
  try {
    const probe = await docker.getContainer(containerName).exec({
      Cmd: ['sh', '-c', 'command -v bash >/dev/null 2>&1'],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await probe.start({ hijack: true, stdin: false });
    await new Promise<void>((resolve, reject) => {
      stream.on('end', () => resolve());
      stream.on('error', (err) => reject(err));
      // resume() drains the stream so 'end' fires — same gotcha as the MCP
      // writer above.
      stream.resume();
    });
    const info = await probe.inspect();
    return info.ExitCode === 0 ? 'bash' : 'sh';
  } catch {
    return 'sh';
  }
}

/** The argv that chowns `target` to the sandbox user while walking AROUND `skip`.
 *
 *  Pure, because the parenthesising is the whole point: `find T -path A -o -path B -prune` binds
 *  `-prune` to B alone, so a second skipped path would be chowned anyway. MEASURED in the sandbox
 *  image, both forms exit 0 and the pruned trees keep their ownership. */
export function chownCmd(target: string, skip: readonly string[]): string[] {
  const owner = `${SANDBOX_USER}:${SANDBOX_USER}`;
  if (skip.length === 0) return ['chown', '-R', owner, target];
  return [
    'find',
    target,
    '(',
    ...skip.flatMap((p, i) => (i === 0 ? ['-path', p] : ['-o', '-path', p])),
    ')',
    '-prune',
    '-o',
    '-exec',
    'chown',
    // A link outside a pruned tree can still point into it.
    '-h',
    owner,
    '{}',
    '+',
  ];
}

/** chown the entire workdir mount to the sandbox user as a one-shot root
 *  exec. Required because the haive_repos named volume often has root-owned
 *  files left behind by clone/ingest steps; the shell runs as `node` and
 *  would otherwise hit "Permission denied" on the first write. Idempotent.
 *
 *  `skip` names the journal and nested read-only mounts such as a task shell's `.git`.
 *  A plain `chown -R` over a read-only mount exits non-zero on every fresh spawn, and that
 *  failure is only logged, so it would read as "writes may be denied" for the whole workspace.
 *  `find -prune` walks around them instead (MEASURED in the sandbox image: exit 0, and the pruned
 *  tree keeps its ownership). */
async function chownWorkdir(
  docker: Docker,
  containerName: string,
  target: string,
  skip: string[] = [],
): Promise<void> {
  const container = docker.getContainer(containerName);
  const cmd = chownCmd(target, skip);
  const exec = await container.exec({
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
    User: '0:0',
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  await new Promise<void>((resolve, reject) => {
    stream.on('end', () => resolve());
    stream.on('error', (err) => reject(err));
    stream.resume();
  });
  const info = await exec.inspect();
  if (info.ExitCode !== 0) {
    throw new Error(`chown exited ${info.ExitCode}`);
  }
}

/**
 * Seed the claude-family first-run state so an interactive shell starts logged in.
 *
 * The container already carries working credentials (CLAUDE_CODE_OAUTH_TOKEN /
 * the mounted auth volume) and `claude -p` runs fine on them — but INTERACTIVE
 * claude keys its first-run flow on `~/.claude.json` alone. With no
 * `hasCompletedOnboarding` it renders the theme picker and then "Select login
 * method" with an OAuth URL, i.e. it asks a logged-in user to log in again.
 * MEASURED in a live shell container: seeding the flag alone takes the same
 * binary straight past both screens.
 *
 * The sandbox-core image bakes that seed (sandbox-image/Dockerfile), so this is
 * a no-op there. A COMPOSED image built on a repo's env-template inherits the
 * template's own base instead — its /home/node is created fresh by the
 * composer's useradd layer — so on every env-replicated repo the file is
 * absent and the Terminal tab asks for a login every time the container is
 * respawned (2 min after the last disconnect).
 *
 * Trust is seeded for the dirs the shell can start in for the same reason: the
 * dialog is per-cwd, lives in the same container-local file, and Haive already
 * runs the same CLI unattended against that exact tree.
 *
 * A MERGE, never a write: the stock base ships the file and the CLI keeps real
 * state in it. Only ever fills in what is missing.
 */
/** Marks `dirs` trusted for claude in a running shell container, which skips its folder-trust
 *  prompt there; a no-op for any other CLI. */
export const seedShellTrust = (
  docker: Docker,
  containerName: string,
  cliName: CliProviderRecord['name'],
  dirs: string[],
): Promise<void> => seedClaudeInteractiveState(docker, containerName, cliName, dirs);

async function seedClaudeInteractiveState(
  docker: Docker,
  containerName: string,
  cliName: CliProviderRecord['name'],
  workdirs: string[],
): Promise<void> {
  if (getCliProviderMetadata(cliName).defaultExecutable !== 'claude') return;
  const dirs = [...new Set(workdirs.filter((d) => d.length > 0))];
  await editTerminalSettings(
    docker,
    containerName,
    CLAUDE_USER_CONFIG_PATH,
    `
    const dirs = ${JSON.stringify(dirs)};
    cur.hasCompletedOnboarding = true;
    if (!cur.theme) cur.theme = "dark";
    cur.projects = cur.projects || {};
    for (const d of dirs) {
      cur.projects[d] = { ...(cur.projects[d] || {}), hasTrustDialogAccepted: true };
    }
  `,
    'seed',
  );
}

/**
 * Put Haive's MCP servers in front of the CLI running in the terminal container.
 *
 * Unlike the cli-exec sandbox this NEVER bind-mounts — it writes through `docker exec` — but the
 * home it writes into depends on the CLI. In a shell of a private-copy CLI it is the private copy,
 * discarded with the container. Grok and amp shells start with empty tmpfs homes and no stored
 * login. In codex shells it is the user's PERMANENT per-provider auth volume, mounted writable
 * (see resolveCliAuthMounts above). A wholesale overwrite is only safe for a file Haive owns
 * outright. Codex config also holds marketplace sources, installed plugins and user settings,
 * so truncating it would permanently break the user's real CLI config. For gemini it holds
 * `selectedAuthType`, which the CLI in the shell needs.
 *
 * `McpConfigFile.delivery` decides which path applies. Every `cli-merge` provider registers through
 * its own `mcp add`, except codex, whose `config.toml` is edited as text: even `codex mcp add` can
 * renew a due OAuth token beside an admitted run (T994.19). The claude binary is the exception: the
 * sandbox hands it a file through `--mcp-config`, which nothing passes to a CLI a person types, so
 * here it is merged into its user-scope config.
 */
async function writeMcpConfigInto(
  docker: Docker,
  containerName: string,
  cliName: CliProviderRecord['name'],
  servers: McpServerSpec[],
  taskId: string | undefined,
): Promise<void> {
  // Even an empty inventory must clear stale Haive-specific entries.
  const reconcile = cliName === 'codex' || cliName === 'grok';
  const config = buildMcpConfigForCli(cliName, servers, SANDBOX_USER_HOME, {}, reconcile);
  if (!config) return;

  if (getCliProviderMetadata(cliName).defaultExecutable === 'claude') {
    await mergeMcpServersIntoJson(docker, containerName, CLAUDE_USER_CONFIG_PATH, servers, taskId);
    return;
  }
  if (config.delivery === 'cli-merge') {
    if (cliName !== 'codex') {
      await addMcpServersViaCli(docker, containerName, cliName, servers);
      return;
    }
    const script = terminalMcpTomlScript(
      config.path,
      servers.length ? config.content : '',
      servers.map((server) => server.name),
    );
    const code = await execDrain(docker, containerName, ['node', '-e', script]);
    if (code !== 0) throw new Error(`Terminal MCP configuration exited ${code}`);
    return;
  }
  if (config.delivery === 'volume-merge') {
    await mergeMcpServersIntoJson(docker, containerName, config.path, servers, taskId);
    return;
  }

  await writeFileInto(docker, containerName, config.path, config.content);
}

/** Register each server with the CLI's own `mcp add`, which merges into its config file instead
 *  of replacing it. It removes only Haive's task-specific names (`haive-*`, `ddev-control`) and
 *  never a server the user added. Runs as the container's user (node), so the files stay owned by
 *  the uid the CLI runs as. */
async function addMcpServersViaCli(
  docker: Docker,
  containerName: string,
  cliName: CliProviderRecord['name'],
  servers: McpServerSpec[],
): Promise<void> {
  const executable = getCliProviderMetadata(cliName).defaultExecutable;
  // The Grok task-volume merge already uses this best-effort remove command.
  // Limit it to Haive-specific names in the terminal's private home.
  for (const name of managedMcpServerNames()) {
    if (isHaiveOwnedMcpName(name))
      await execDrain(docker, containerName, [executable, 'mcp', 'remove', name]);
  }
  for (const server of resolveStdioMcpServers(servers)) {
    const code = await execDrain(docker, containerName, [
      executable,
      ...buildMcpAddArgv(cliName, server),
    ]);
    if (code !== 0) {
      log.warn(
        { containerName, cli: cliName, server: server.name, code },
        'mcp add exited non-zero',
      );
    }
  }
}

// The seed, reattach trust update and MCP merge may all target the same private file.
async function editTerminalSettings(
  docker: Docker,
  containerName: string,
  targetPath: string,
  edit: string,
  operation: 'seed' | 'mcp',
  taskId?: string,
): Promise<void> {
  const claude = targetPath === CLAUDE_USER_CONFIG_PATH;
  const script = `
    const fs = require("fs");
    const p = ${JSON.stringify(targetPath)};
    ${USER_SETTINGS_READER}
    ${USER_SETTINGS_WRITER}
    const cur = readUserSettings(p, { terminal: true, allowMissing: true, comments: ${!claude} });
    ${edit}
    fs.mkdirSync(require("path").dirname(p), { recursive: true });
    writeUserSettings(p, cur);
  `;
  const code = await withGeminiSettingsLock(`${containerName}:${targetPath}`, () =>
    execDrain(docker, containerName, ['node', '-e', script]),
  );
  if (code !== 0) {
    log.warn(
      { taskId, containerName, targetPath, code },
      code === MALFORMED_SETTINGS_EXIT
        ? claude
          ? 'Terminal edit refused malformed .claude.json'
          : 'Gemini MCP merge refused malformed settings.json'
        : operation === 'seed'
          ? 'claude first-run seed failed — terminal may ask to log in'
          : 'mcp json merge exited non-zero',
    );
  }
}

async function mergeMcpServersIntoJson(
  docker: Docker,
  containerName: string,
  targetPath: string,
  servers: McpServerSpec[],
  taskId?: string,
): Promise<void> {
  const incoming = JSON.stringify(JSON.stringify(serversToJsonObject(servers)));
  await editTerminalSettings(
    docker,
    containerName,
    targetPath,
    `cur.mcpServers = { ...(cur.mcpServers || {}), ...JSON.parse(${incoming}) };`,
    'mcp',
    taskId,
  );
}

async function connectSandboxNetwork(docker: Docker, containerName: string): Promise<void> {
  const network = process.env.SANDBOX_NETWORK || networkName('sandbox');
  await docker.getNetwork(network).connect({ Container: containerName });
}

async function provisionGitCredential(
  docker: Docker,
  containerName: string,
  repositoryId: string,
  userId: string,
  secret: string,
  when: 'create' | 'reuse',
): Promise<number | undefined> {
  await installGitCredentialHelper(docker, containerName, when).catch((err) => {
    log.warn({ err, containerName }, 'git credential helper install failed');
  });
  return refreshGitCredentialToken(docker, containerName, repositoryId, userId, secret).catch(
    (err) => {
      log.warn({ err, containerName }, 'git credential token write failed');
      return undefined;
    },
  );
}

/** Writes a fresh git credential token where the helper reads it; returns its mint time. */
export async function refreshGitCredentialToken(
  docker: Docker,
  containerName: string,
  repositoryId: string,
  userId: string,
  secret: string,
): Promise<number> {
  const mintedAt = Date.now();
  const token = signRepoGitCredToken(repositoryId, userId, secret);
  await writeFileInto(docker, containerName, GIT_CRED_TOKEN_PATH, token, {
    atomic: true,
    ownerOnly: true,
  });
  return mintedAt;
}

async function installGitCredentialHelper(
  docker: Docker,
  containerName: string,
  when: 'create' | 'reuse',
): Promise<void> {
  await writeFileInto(docker, containerName, GIT_CRED_HELPER_PATH, GIT_CRED_HELPER_JS, {
    atomic: true,
  });
  // A reused container keeps the git config its user may have changed since.
  if (when === 'reuse') return;
  const code = await execDrain(docker, containerName, [
    'git',
    'config',
    '--global',
    'credential.helper',
    `!node ${GIT_CRED_HELPER_PATH}`,
  ]);
  if (code !== 0) throw new Error(`git config credential.helper exited ${code}`);
}

/** Write a file into the container by piping content over the exec's stdin
 *  (cat > path), avoiding any shell-escaping of the content itself. */
/**
 * tmux settings the browser terminal depends on.
 *
 * `mouse on`: the shell runs inside a tmux session that owns the alternate screen,
 * so the xterm buffer is always 'alternate' — there the browser terminal converts
 * the mouse wheel into cursor-key escapes, which bash reads as history navigation
 * instead of scrolling earlier output. `mouse on` makes tmux consume the wheel and
 * scroll its own pane history (copy mode).
 *
 * `set-clipboard on`: tmux 3.3a defaults this to `external`, which DROPS an
 * application's OSC 52 outright — MEASURED, an isolated probe server forwarded the
 * payload to the outer pty under `on` and not under `external`. The sandbox image
 * carries no xclip/xsel/wl-copy, so OSC 52 is the only clipboard route a TUI has,
 * and every copy one reported making was discarded here before any browser saw it.
 * Deliberately NOT `allow-passthrough on`: Claude Code emits the plain sequence
 * alongside its DCS-wrapped copy, so this alone is enough, and passthrough would
 * let anything in the sandbox write arbitrary escape sequences into the user's
 * browser terminal.
 */
async function applyTmuxSettings(docker: Docker, containerName: string): Promise<void> {
  await writeFileInto(
    docker,
    containerName,
    `${SANDBOX_USER_HOME}/.tmux.conf`,
    'set -g mouse on\nset -g set-clipboard on\n',
  );
  // `has-session` guard because a bare `tmux set` STARTS a server, and it is the
  // first real attach that seeds the server's env (terminal-session-manager) — a
  // server pre-started here would leave the shell without its provider env vars.
  // Non-zero exit just means there is no server yet; the conf above covers that.
  await execDrain(docker, containerName, [
    'sh',
    '-c',
    'tmux has-session 2>/dev/null && tmux set -g set-clipboard on',
  ]);
}

async function writeFileInto(
  docker: Docker,
  containerName: string,
  targetPath: string,
  content: string,
  opts: { atomic?: boolean; ownerOnly?: boolean } = {},
): Promise<void> {
  const container = docker.getContainer(containerName);
  const parent = parentDir(targetPath);
  if (parent && parent !== '/' && parent !== '') {
    const code = await execDrain(docker, containerName, [
      'sh',
      '-c',
      `mkdir -p ${shellQuote(parent)}`,
    ]);
    if (code !== 0) throw new Error(`mkdir ${parent} exited ${code}`);
  }
  // atomic: rename a temp file over the target so no reader sees half of it. ownerOnly: mode 0600.
  const target = shellQuote(targetPath);
  const temp = `${target}.$$`;
  const command = opts.atomic ? `cat > ${temp} && mv -f ${temp} ${target}` : `cat > ${target}`;
  const write = await container.exec({
    Cmd: ['sh', '-c', opts.ownerOnly ? `umask 077 && ${command}` : command],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
  });
  const wstream = await write.start({ hijack: true, stdin: true });
  wstream.write(content);
  wstream.end();
  await new Promise<void>((resolve, reject) => {
    wstream.on('end', () => resolve());
    wstream.on('error', (err) => reject(err));
    wstream.resume();
  });
  // Surface a failed write (e.g. permission denied on a root-owned dir) instead
  // of silently leaving the target missing — otherwise it only shows up later
  // as a MODULE_NOT_FOUND when something tries to run the file.
  const info = await write.inspect();
  if (typeof info.ExitCode === 'number' && info.ExitCode !== 0) {
    throw new Error(`write ${targetPath} exited ${info.ExitCode}`);
  }
}

/** Run a command in the container, drain its output, return the exit code. */
async function execDrain(
  docker: Docker,
  containerName: string,
  cmd: string[],
  user?: string,
): Promise<number> {
  const exec = await docker.getContainer(containerName).exec({
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
    ...(user ? { User: user } : {}),
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  await new Promise<void>((resolve, reject) => {
    stream.on('end', () => resolve());
    stream.on('error', (err) => reject(err));
    stream.resume();
  });
  const info = await exec.inspect();
  return info.ExitCode ?? -1;
}

function parentDir(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx <= 0) return '/';
  return trimmed.slice(0, idx);
}

function isNotFoundError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { statusCode?: number; reason?: string; message?: string };
  if (e.statusCode === 404) return true;
  if (typeof e.message === 'string' && /no such container/i.test(e.message)) return true;
  return false;
}

function isConflictError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { statusCode?: number; message?: string };
  if (e.statusCode === 409) return true;
  if (typeof e.message === 'string' && /already in use/i.test(e.message)) return true;
  return false;
}

function isAlreadyRunningError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { statusCode?: number; message?: string };
  if (e.statusCode === 304) return true;
  if (typeof e.message === 'string' && /already started/i.test(e.message)) return true;
  return false;
}
