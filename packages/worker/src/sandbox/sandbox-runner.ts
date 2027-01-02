import { CLAIMS_MCP_TOKEN_DIR, CLAIMS_MCP_TOKEN_PATH } from './claims-mcp-server.js';
import { readCapturedLog, type CaptureLogLimits } from './captured-log.js';
import { privateHomeCopyPrelude, codexCredentialLinksPrelude } from './private-home-preparation.js';
import { releaseCodexClaim, refreshCodexCredentials } from './codex-credentials.js';
import { codexMcpPrelude } from './codex-mcp.js';
import type {
  ExecutionControl,
  ExecutionLifecycleEvent,
} from '../cli-executor/execution-control.js';
import { createPlanChatSnapshot, type PlanChatSnapshot } from '../plan/chat-snapshot.js';
import { PLAN_CHAT_SNAPSHOT_PATH } from '../plan/chat-snapshot-contract.js';
import { wrapperVolumeName, wrapperWorkerRoot } from './wrapper-paths.js';
import {
  assertOwnedEgressRun,
  assertOwnedSandboxResources,
  runOwnedHook,
  type OwnedSandboxResources,
} from './owned-resources.js';
import { ResourceRefusal, assertMounts } from '../benchmark/resource-guards.js';
import { SANDBOX_CORE_IMAGE } from './image-composer.js';
import { randomUUID } from 'node:crypto';
import { chmod, chown, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { IN_STACK_OLLAMA_HOSTS, logger, type CliNetworkPolicy } from '@haive/shared';
import {
  defaultDockerRunner,
  type DockerRunner,
  type DockerRunOpts,
  type DockerRunResult,
  type DockerVolumeMount,
} from './docker-runner.js';
import { createEgressGateway, type EgressGateway } from './egress-gateway.js';
import { ensureSandboxCoreImage } from './sandbox-core-image.js';
import { OLLAMA_THINKING_PROXY_HOST } from '../cli-adapters/ollama-thinking-proxy.js';
import { OPENROUTER_COMPAT_PROXY_HOST } from '../cli-adapters/openrouter-proxy.js';
import { SANDBOX_GID, SANDBOX_UID } from './sandbox-identity.js';
import { GeminiSettingsPreparationError, geminiMcpPrelude } from './gemini-settings.js';
import { resolveRunnerCaps } from './runtime-caps.js';

export { SANDBOX_GID, SANDBOX_UID, SANDBOX_USER_HOME } from './sandbox-identity.js';

const log = logger.child({ module: 'sandbox-runner' });

const DEFAULT_SANDBOX_IMAGE = process.env.SANDBOX_IMAGE ?? SANDBOX_CORE_IMAGE;
const DEFAULT_WRAPPER_VOLUME = wrapperVolumeName();
const DEFAULT_WRAPPER_SANDBOX_PATH = '/haive/wrappers';
export const SANDBOX_WORKDIR = '/haive/workdir';
export const SANDBOX_USER = 'node';
const DEFAULT_WORKDIR = SANDBOX_WORKDIR;
// uid:gid the sandbox runs as (SANDBOX_USER = node). A captured-log dir is chowned
// to this so the CLI (running as node) can write its log into the writable mount.
// Exported so worktree creation can chown the tree to the same owner: the sandbox
// runs as node and never chowns its own workdir (unlike the terminal container), so a
// root-owned worktree is silently unwritable to the agent.
/** The in-stack Ollama host a spec targets via ANTHROPIC_BASE_URL, or null when
 *  it targets an external/cloud endpoint (or none). Drives the models-network
 *  attach + NO_PROXY bypass so a local Ollama model is reachable directly rather
 *  than through the egress proxy. */
function inStackModelsHost(env: Record<string, string> | undefined): string | null {
  const base = env?.ANTHROPIC_BASE_URL;
  if (!base) return null;
  try {
    const host = new URL(base).hostname;
    return IN_STACK_OLLAMA_HOSTS.has(host) ? host : null;
  } catch {
    return null;
  }
}

export interface SandboxExtraFile {
  /** Absolute path inside the sandbox container. */
  containerPath: string;
  content: string;
  /** System settings are ignored by Gemini unless owned by root. */
  rootOwned?: boolean;
  /** Secret-bearing per-process policy: private parent, sandbox-readable file only. */
  private?: boolean;
  /** Mint the invocation token only after admission. Its bytes never enter the wrappers volume. */
  stdinToken?: () => string;
}

/**
 * Collapse extra files that claim the same container path, keeping the FIRST.
 *
 * A duplicate target is not a soft warning to docker — it refuses to start the container
 * at all ("Duplicate mount point: <path>"), so a single collision between two independent
 * mask sources fails every CLI invocation on the affected repo. Deduping here rather than
 * at each composition site means the invariant holds for callers that have not been
 * written yet.
 *
 * Exported for unit testing.
 */
export function dedupeExtraFilesByPath(files: SandboxExtraFile[]): SandboxExtraFile[] {
  const seen = new Set<string>();
  const out: SandboxExtraFile[] = [];
  for (const f of files) {
    if (seen.has(f.containerPath)) {
      log.debug({ containerPath: f.containerPath }, 'dropped a duplicate sandbox mask mount');
      continue;
    }
    seen.add(f.containerPath);
    out.push(f);
  }
  return out;
}

/**
 * Refuse to place an extra file, or any other mount, inside a CLI auth-volume mount.
 *
 * Docker materialises a missing file mount target INSIDE the volume, owned by root, and that stub
 * outlives the container — the CLI, running as uid 1000, then cannot write its own config. That is
 * how a grok task reached `Permission denied (os error 13)` on `plugin marketplace add`: earlier
 * invocations had bind-mounted an MCP config at `~/.grok/config.toml`. The mount is also opaque
 * while it is up, so anything else the real file held (grok's marketplace sources and installed
 * plugins, gemini's `selectedAuthType`) is invisible to that run.
 *
 * Scoped to `kind: 'auth'` on purpose. Nesting under the REPO mount is not a mistake — it is
 * exactly how secret masking and the worktree gitfile mask work, and both must keep working.
 *
 * Fails loud rather than degrading: the alternative is a root-owned stub in a volume that only
 * surfaces as an unrelated permission error, several steps later. Exported for unit testing.
 */
export function assertNoAuthVolumeNesting(
  files: SandboxExtraFile[],
  mounts: DockerVolumeMount[],
): void {
  const authTargets = mounts.filter((m) => m.kind === 'auth').map((m) => m.target);
  const placed = [
    ...files.map((f) => ({ what: 'extra file', path: f.containerPath })),
    ...mounts.filter((m) => m.kind !== 'auth').map((m) => ({ what: 'mount', path: m.target })),
  ];
  for (const { what, path } of placed) {
    const conflict = authTargets.find((target) => path.startsWith(`${target}/`));
    if (!conflict) continue;
    throw new Error(
      `sandbox ${what} ${path} is inside the auth-volume mount ${conflict}. ` +
        'Bind-mounting there leaves a root-owned stub in the volume that the CLI cannot write, ' +
        "and hides the real file's other contents for the length of the run. Deliver it through " +
        "the CLI's own config writer instead (see McpDelivery in sandbox/mcp-config.ts).",
    );
  }
}

export interface SandboxRunSpec extends ExecutionControl {
  planSnapshot?: PlanChatSnapshot;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Ephemeral repository env values must not enter Docker's argv. */
  privateEnvNames?: readonly string[];
  wrapperContent?: string | null;
  /** Shell run first in an outer `sh`, which then execs the command (or the wrapper) unchanged. */
  prelude?: string;
  /** The private token uses stdin and tmpfs. Other extra files use wrappers volume subpaths. */
  extraFiles?: SandboxExtraFile[];
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  signal?: AbortSignal;
  /** Interactive mode: open the container's stdin (docker `-i`) for mid-run
   *  steering. Default off keeps the one-shot path. */
  interactive?: boolean;
  /** Written to the container's stdin immediately after start (the prompt as an
   *  NDJSON user-message). Only used when interactive. */
  stdinInitial?: string;
  /** The prompt when it is too large for argv; the runner writes it and closes
   *  stdin. See CliCommandSpec.stdinPrompt. */
  stdinPrompt?: string;
  /** Receives the container's writable stdin so the caller can inject more
   *  input mid-run. Only invoked when interactive. */
  onStdinWritable?: (writable: NodeJS.WritableStream) => void;
  /** When set, mount a WRITABLE dir at `containerDir` and read
   *  `<containerDir>/<fileName>` back out as `SandboxRunResult.capturedLog` after the
   *  run. Recovers a CLI's own log file from the `--rm` sandbox — agy logs
   *  provider-fatal errors there while exiting 0 with empty stdout. */
  captureDir?: { containerDir: string; fileName: string };
  /** Asked right before the container is created; false starts none. */
  beforeRun?: () => Promise<boolean>;
  /** Wraps the container create; see DockerRunOpts.guardCreate. */
  createFence?: DockerRunOpts['guardCreate'];
}

export interface SandboxRunnerOptions {
  /** Bounded diagnostic/identity readback; injectable for small-limit controls. */
  captureLogLimits?: CaptureLogLimits;
  /** Opt-in: every resource of the run is the benchmark install's own (see owned-resources.ts).
   *  Absent, the run is exactly the production run. */
  resources?: OwnedSandboxResources;
  image?: string;
  wrapperVolumeName?: string;
  wrapperWorkerPath?: string;
  wrapperSandboxPath?: string;
  workdir?: string;
  docker?: DockerRunner;
  extraMounts?: DockerVolumeMount[];
  networkPolicy?: CliNetworkPolicy | null;
  /** Egress allow-set for the CLI's own model/auth servers (adapter defaults ∪
   *  provider extras). Under `allowlist` these are added to the user's domains;
   *  under `none` they become the ONLY domains the squid gateway permits. Empty
   *  under `none` keeps the no-internet fast path (no gateway). */
  egressDomains?: string[];
  /** Stamped onto the spawned container as `haive.task.id=<taskId>` so cancel can find and kill it. */
  taskId?: string;
  /** Stamped as `haive.invocation.id=<invocationId>`. The task label alone can only kill a
   *  task's ENTIRE fan-out, which is right for Stop/cancel and wrong for preemption: the
   *  sweeper frees exactly one agent slot, so it has to name exactly one container. Container
   *  names are `haive-cli-<randomUUID>` and carry no invocation identity, so this label is the
   *  only handle on a single run. */
  invocationId?: string;
  /** Provider Test identity; independent of task/invocation ownership. */
  probeIdentity?: { id: string; scope: string };
  /** `hostname:ip` entries resolving the task's own runtime, which no DNS the container can
   *  see knows about. */
  addHosts?: string[];
  /** Hostnames the squid egress proxy must NOT be asked for. The task's runtime lives on the
   *  internal sandbox network and is reached directly; sent through the proxy it would be
   *  denied, since the allow-set covers the user's external domains. Inert when no gateway
   *  is in play (policy `full` sets no proxy at all). */
  noProxyHosts?: string[];
}

export interface SandboxRunResult extends DockerRunResult {
  resolvedCommand: string;
  wrapperId: string | null;
  /** Tail of the captured CLI log when `spec.captureDir` was set, else null. */
  capturedLog?: string | null;
  /** Whole-log identity lines; null means incomplete/unreadable, undefined means legacy capture. */
  capturedModelLog?: string | null;
}

/** Replace each `privateCopy` mount with its volume read-only plus a tmpfs at the target, and
 *  the shell that fills the tmpfs before anything else runs. A copy that fails is made once more
 *  into an emptied tmpfs, since a writer (01b's plugin install) can move a file mid-copy and leave
 *  what was already copied behind; a second failure stops the run. The terminals use it too. */
export function expandPrivateCopies(
  mounts: readonly DockerVolumeMount[],
  codexAdmitted = false,
  codexCommand = 'codex',
): {
  mounts: DockerVolumeMount[];
  seed: string;
} {
  const out: DockerVolumeMount[] = [];
  let seed = '';
  let index = 0;
  for (const m of mounts) {
    if (!m.privateCopy) {
      out.push(m);
      continue;
    }
    const from = `/haive/private-copy/${index++}`;
    out.push(
      { source: m.source, target: from, readOnly: true },
      {
        source: '',
        target: m.target,
        tmpfs: true,
        tmpfsExec: { uid: SANDBOX_UID, gid: SANDBOX_GID },
      },
    );
    seed += privateHomeCopyPrelude(from, m.target, m.codexSharedCredentials);
    if (m.emptyGeminiMcp || m.geminiMcpNames?.length)
      seed += geminiMcpPrelude(m.target, m.emptyGeminiMcp ? undefined : m.geminiMcpNames);
    if (m.codexSharedCredentials) {
      seed +=
        codexCredentialLinksPrelude(m.target) +
        codexMcpPrelude(m.target, codexAdmitted, codexCommand);
    }
  }
  return { mounts: out, seed };
}

/**
 * Execute a command inside the haive-cli-sandbox image.
 *
 * If `wrapperContent` is provided, the content is materialized to a
 * unique path on the shared haive_wrappers volume, chmod +x, and used as
 * the invoked executable in place of spec.command. The wrapper file is
 * cleaned up after the run regardless of exit code.
 *
 * Mounts only this run's own subpaths of the wrapper volume, never its root; no worker fs
 * leaks into the sandbox. Host Docker daemon resolves the named volume.
 */
export async function runInSandbox(
  spec: SandboxRunSpec,
  options: SandboxRunnerOptions = {},
): Promise<SandboxRunResult> {
  const image = options.image ?? DEFAULT_SANDBOX_IMAGE;
  const resources = options.resources;
  if (resources) {
    assertOwnedSandboxResources(resources, {
      image,
      supervisionInstallId: spec.supervision?.installId,
      defaultWrapperWorkerRoot: wrapperWorkerRoot(),
    });
    if (resources.egress === undefined) {
      // Without a proven private egress scope an owned sandbox has no network of its own to the internet.
      if (options.networkPolicy?.mode !== 'none' || (options.egressDomains ?? []).length > 0) {
        throw new ResourceRefusal(
          'network_unowned',
          'an owned sandbox runs only with network none',
        );
      }
    } else {
      assertOwnedEgressRun(resources.egress, {
        networkPolicy: options.networkPolicy,
        egressDomains: options.egressDomains,
        env: spec.env,
        noProxyHosts: options.noProxyHosts,
        addHosts: options.addHosts,
      });
    }
    if (!spec.supervision) {
      throw new ResourceRefusal('label_conflict', 'an owned sandbox needs a supervised run');
    }
  }
  const volumeName =
    resources?.wrappers.volume ?? options.wrapperVolumeName ?? DEFAULT_WRAPPER_VOLUME;
  const workerRoot =
    resources?.wrappers.workerPath ?? options.wrapperWorkerPath ?? wrapperWorkerRoot();
  const wrapperSandboxRoot =
    resources?.wrappers.sandboxPath ?? options.wrapperSandboxPath ?? DEFAULT_WRAPPER_SANDBOX_PATH;
  const workdir = options.workdir ?? DEFAULT_WORKDIR;
  const runner = options.docker ?? defaultDockerRunner;

  // A provider with no install lines and no Dockerfile extras resolves to no derived image
  // (image-cache.ts), so this runs the locally-built base DIRECTLY — and a pruned host
  // would otherwise fail here at `docker run`. A no-op for a derived tag, and for a base
  // an operator pinned themselves via SANDBOX_IMAGE.
  await ensureSandboxCoreImage(image, runner);

  const mounts: DockerVolumeMount[] = [...(options.extraMounts ?? [])];

  const policy = options.networkPolicy ?? null;

  let codexClaim: string | undefined;
  let codexAdmitted = false;
  let wrapperId: string | null = null;
  let wrapperWorkerPath: string | null = null;
  let resolvedCommand = spec.command;
  let stdinToken: (() => string) | undefined;
  let gateway: EgressGateway | null = null;
  const extraFileDirs: { path: string; private: boolean }[] = [];
  let captureHostDir: string | null = null;
  let planSnapshot: Awaited<ReturnType<typeof createPlanChatSnapshot>> | null = null;
  const pendingCleanups: Promise<unknown>[] = [];

  try {
    if (spec.planSnapshot) {
      planSnapshot = await createPlanChatSnapshot(workerRoot, spec.planSnapshot);
      mounts.push({
        source: volumeName,
        subpath: planSnapshot.subpath,
        target: PLAN_CHAT_SNAPSHOT_PATH,
        readOnly: true,
      });
    }
    const egress = options.egressDomains ?? [];
    const privateScope = resources?.egress !== undefined;
    if (!privateScope && policy?.mode === 'allowlist') {
      // Allowlist: the user's domains plus the CLI's own model/auth domains, so
      // the agent reaches its model without the user hand-listing the host.
      gateway = await createEgressGateway({
        domains: [...new Set([...policy.domains, ...egress])],
        ips: policy.ips,
      });
    } else if (!privateScope && policy?.mode === 'none' && egress.length > 0) {
      // `none` blocks all internet, but the CLI still needs its model/auth
      // servers. Spin up the same squid gateway allowing ONLY those domains; the
      // internal api network is attached as a 2nd NIC (resolveApiConnectNetworks).
      gateway = await createEgressGateway({ domains: [...new Set(egress)], ips: [] });
    }

    if (spec.wrapperContent && spec.wrapperContent.trim().length > 0) {
      wrapperId = randomUUID();
      const fileName = 'wrapper.sh';
      wrapperWorkerPath = join(workerRoot, wrapperId, fileName);
      const wrapperSandboxPath = `${wrapperSandboxRoot}/${wrapperId}/${fileName}`;
      await mkdir(dirname(wrapperWorkerPath), { recursive: true });
      await writeFile(wrapperWorkerPath, normalizeWrapperContent(spec.wrapperContent), 'utf8');
      await chmod(wrapperWorkerPath, 0o755);
      resolvedCommand = wrapperSandboxPath;
      mounts.push({
        source: volumeName,
        subpath: `${wrapperId}/${fileName}`,
        target: wrapperSandboxPath,
        readOnly: true,
      });
    }

    assertNoAuthVolumeNesting(spec.extraFiles ?? [], mounts);
    if (spec.extraFiles && spec.extraFiles.length > 0) {
      // Docker rejects the WHOLE `docker run` with "Duplicate mount point" if two mounts
      // share a target, so one container path may be claimed only once. Independent mask
      // sources can legitimately pick the same file — `.ddev/traefik/certs/<project>.key`
      // is both a `#ddev-generated` file and a `**/*.key` secret — and neither knows what
      // the other selected. First entry wins, which makes the composition ORDER at the
      // call site the precedence rule: exec-core lists secret masks first, so an empty
      // secrecy mask always beats a real-bytes integrity mask on a collision (hiding the
      // contents also prevents writing them, so nothing is lost either way).
      const deduped = dedupeExtraFilesByPath(spec.extraFiles);
      for (let i = 0; i < deduped.length; i++) {
        const ef = deduped[i]!;
        if (ef.stdinToken) {
          if (resources || ef.containerPath !== CLAIMS_MCP_TOKEN_PATH || !ef.private || ef.content)
            throw new Error('Invalid private token mount');
          stdinToken = ef.stdinToken;
          mounts.push({
            source: '',
            target: CLAIMS_MCP_TOKEN_DIR,
            tmpfs: true,
            tmpfsSizeBytes: 65536,
          });
          continue;
        }
        const efId = randomUUID();
        const efDir = join(workerRoot, efId);
        const efHostPath = join(efDir, `extra-${i}`);
        extraFileDirs.push({ path: efDir, private: ef.private === true });
        try {
          await mkdir(efDir, { recursive: true, ...(ef.private ? { mode: 0o700 } : {}) });
          const handle = await open(efHostPath, 'wx', ef.private ? 0o600 : undefined);
          try {
            await handle.writeFile(ef.content, 'utf8');
            if (ef.private) {
              await handle.chown(SANDBOX_UID, SANDBOX_GID);
              await handle.chmod(0o400);
            }
            if (ef.rootOwned) {
              await handle.chown(0, 0);
              await handle.chmod(0o444);
            }
          } finally {
            await handle.close();
          }
        } catch (cause) {
          if (!ef.rootOwned) throw cause;
          const error = new GeminiSettingsPreparationError(cause);
          log.warn(
            {
              taskId: options.taskId,
              invocationId: options.invocationId,
              kind: error.kind,
              cause: error.cause,
            },
            'Gemini system policy preparation refused dispatch',
          );
          throw error;
        }
        mounts.push({
          source: volumeName,
          subpath: `${efId}/extra-${i}`,
          target: ef.containerPath,
          readOnly: true,
        });
      }
    }

    // Writable capture dir: mount a fresh per-run subdir of the wrappers volume at
    // `containerDir` so the CLI can write its log into it (agy reports provider-fatal
    // errors ONLY to its log, exiting 0). Chowned to the sandbox uid because the CLI
    // runs as node; read back + cleaned up after the run.
    if (spec.captureDir) {
      const captureId = randomUUID();
      captureHostDir = join(workerRoot, captureId);
      await mkdir(captureHostDir, { recursive: true });
      await chown(captureHostDir, SANDBOX_UID, SANDBOX_GID).catch((err: unknown) => {
        log.warn({ err, captureHostDir }, 'failed to chown capture dir');
      });
      mounts.push({
        source: volumeName,
        subpath: captureId,
        target: spec.captureDir.containerDir,
        readOnly: false,
      });
    }

    const modelsHost = inStackModelsHost(spec.env);
    const network = resources
      ? (resources.networks.sandbox ?? 'none')
      : resolveDockerNetwork(policy, gateway);
    const env = resources?.egress
      ? { ...(spec.env ?? {}), ...resources.egress.proxyEnv }
      : mergeProxyEnv(spec.env, gateway, modelsHost, options.noProxyHosts ?? []);

    // Per-container caps for the CLI-exec sandbox (same governor as the runtime runners;
    // null when disabled). The per-task tasks.memoryLimitMb/cpuLimitMilli override — which
    // POST /tasks resourceLimits was built for — applies here.
    const sandboxCaps = resources
      ? resources.caps
      : options.taskId
        ? await resolveRunnerCaps(options.taskId)
        : null;

    const expanded = expandPrivateCopies(mounts);
    const finalMounts = resources
      ? expanded.mounts.map((m) =>
          m.tmpfs && !m.readOnly && m.tmpfsSizeBytes === undefined
            ? { ...m, tmpfsSizeBytes: resources.tmpfsBytes }
            : m,
        )
      : expanded.mounts;
    if (resources) {
      assertMounts(finalMounts, {
        ownedVolumes: new Set(resources.owned.volumes),
        bindRoots: resources.owned.bindRoots,
      });
    }

    // Check after slow setup and before the final cancellation poll. Sequential
    // steps share their first admission through synthesis.
    for (const mount of options.extraMounts ?? []) {
      if (mount.codexSharedCredentials && mount.privateCopy && !mount.codexLogin?.apiKey) {
        const claim = mount.codexLogin?.invocationId ?? options.invocationId ?? randomUUID();
        const sequence = mount.codexLogin?.sequence;
        if (sequence?.runner) {
          codexClaim = claim;
          codexAdmitted = sequence.admitted === true;
          continue;
        }
        codexAdmitted = await refreshCodexCredentials(
          mount.source,
          runner,
          {
            image,
            network,
            env,
            command: resolvedCommand,
            signal: spec.signal,
            mounts: wrapperId
              ? mounts.filter((m) => m.source === volumeName && m.target === resolvedCommand)
              : [],
            addHosts: options.addHosts,
            connectNetworks: resolveApiConnectNetworks(policy, gateway, modelsHost !== null),
          },
          sequence?.timeoutMs ?? spec.timeoutMs,
          claim,
          mount.codexLogin,
        );
        if (sequence) {
          sequence.runner = runner;
          sequence.admitted = codexAdmitted;
        }
        codexClaim = claim;
      }
    }

    if (spec.beforeRun && !(await spec.beforeRun())) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
        resolvedCommand,
        wrapperId,
        capturedLog: null,
      };
    }
    // Build the native reconciliation only after admission has completed. API-key homes
    // carry no subscription login and cannot rotate a shared refresh token.
    codexAdmitted ||= (options.extraMounts ?? []).some((m) => m.codexLogin?.apiKey);
    // Consume exactly one line before any CLI or provider prelude can read stdin.
    // The subshell keeps the restrictive umask and token variable local to this write.
    const tokenLine = stdinToken ? stdinToken() + '\n' : '';
    const prelude =
      (stdinToken
        ? `(set +x; umask 077; IFS= read -r bearer && printf '%s' "$bearer" > ${CLAIMS_MCP_TOKEN_PATH}) || exit 1\n`
        : '') +
      expandPrivateCopies(mounts, codexAdmitted, resolvedCommand).seed +
      (spec.prelude ?? '');
    const ownedName = resources ? await resources.containers.reserve('cli') : undefined;
    const result = await runner.run({
      image,
      cmd: prelude
        ? [
            stdinToken ? '/bin/sh' : 'sh',
            '-c',
            `${prelude}exec "$@"`,
            'sh',
            resolvedCommand,
            ...spec.args,
          ]
        : [resolvedCommand, ...spec.args],
      env,
      ...(spec.privateEnvNames?.length ? { privateEnvNames: spec.privateEnvNames } : {}),
      mounts: finalMounts,
      workdir,
      network,
      connectNetworks: resources
        ? []
        : resolveApiConnectNetworks(policy, gateway, modelsHost !== null),
      addHosts: options.addHosts,
      user: 'node',
      labels:
        options.taskId || options.invocationId || options.probeIdentity || resources
          ? {
              ...resources?.labels,
              ...(options.probeIdentity
                ? {
                    'haive.probe.id': options.probeIdentity.id,
                    'haive.auth.scope': options.probeIdentity.scope,
                  }
                : {}),
              ...(options.taskId ? { 'haive.task.id': options.taskId } : {}),
              ...(options.invocationId ? { 'haive.invocation.id': options.invocationId } : {}),
            }
          : undefined,
      ...(resources ? { pull: 'never' as const } : {}),
      ...(sandboxCaps
        ? {
            memoryLimitMb: sandboxCaps.memoryMb,
            cpuLimitMilli: Math.round(sandboxCaps.cpus * 1000),
            pidsLimit: sandboxCaps.pidsLimit,
          }
        : {}),
      timeoutMs: spec.timeoutMs,
      ...(spec.onOutputBytes ? { onOutputBytes: spec.onOutputBytes } : {}),
      ...(resources
        ? {
            onLifecycle: (event: ExecutionLifecycleEvent) => {
              if (event.type === 'created') {
                void runOwnedHook(() => resources.containers.created(event.name, event.id));
              }
              spec.onLifecycle?.(event);
            },
          }
        : spec.onLifecycle
          ? { onLifecycle: spec.onLifecycle }
          : {}),
      ...(spec.deadline ? { deadline: spec.deadline } : {}),
      ...(spec.supervision
        ? {
            supervision: ownedName
              ? { ...spec.supervision, containerName: ownedName }
              : spec.supervision,
          }
        : {}),
      onStdoutChunk: spec.onStdoutChunk,
      onStderrChunk: spec.onStderrChunk,
      signal: spec.signal,
      interactive: spec.interactive,
      stdinInitial:
        tokenLine && spec.interactive ? tokenLine + (spec.stdinInitial ?? '') : spec.stdinInitial,
      stdinPrompt:
        tokenLine && !spec.interactive ? tokenLine + (spec.stdinPrompt ?? '') : spec.stdinPrompt,
      onStdinWritable: spec.onStdinWritable,
      guardCreate: spec.createFence,
      // Only a run that reserves claim notices has the hook; every other run keeps its options.
      ...(spec.beforePromptStart ? { beforePromptStart: spec.beforePromptStart } : {}),
    });
    if (resources && result.cleanup) {
      await runOwnedHook(() => resources.containers.cleaned(result.cleanup!));
    }
    // Stream the capture once before cleanup. Diagnostic consumers keep the exact tail;
    // identity consumers get bounded whole-log evidence, never a partial exact match.
    let capturedLog: string | null = null;
    let capturedModelLog: string | null = null;
    if (captureHostDir && spec.captureDir) {
      try {
        const captured = await readCapturedLog(
          join(captureHostDir, spec.captureDir.fileName),
          options.captureLogLimits,
        );
        capturedLog = captured.capturedLog;
        capturedModelLog = captured.capturedModelLog;
        if (capturedModelLog === null)
          log.warn(
            'Captured model identity exceeded extraction limits; served model remains unknown',
          );
      } catch (err) {
        log.warn({ err }, 'Could not read captured diagnostic log; served model remains unknown');
      }
    }
    return {
      ...result,
      resolvedCommand,
      wrapperId,
      capturedLog,
      ...(spec.captureDir ? { capturedModelLog } : {}),
    };
  } finally {
    for (const mount of options.extraMounts ?? []) {
      if (codexClaim && mount.codexSharedCredentials && mount.privateCopy) {
        await releaseCodexClaim(mount, runner, codexClaim);
      }
    }
    if (wrapperWorkerPath) {
      const wrapperDir = dirname(wrapperWorkerPath);
      pendingCleanups.push(
        rm(wrapperDir, { recursive: true, force: true }).catch((err: unknown) => {
          log.warn({ err, wrapperDir }, 'failed to cleanup wrapper dir');
        }),
      );
    }
    for (const { path: efDir, private: isPrivate } of extraFileDirs) {
      const cleanup = rm(efDir, { recursive: true, force: true }).catch((err: unknown) => {
        log.warn({ err, efDir }, 'failed to cleanup extra file dir');
      });
      // Do not return with secret-bearing payload cleanup still pending. Ordinary files
      // retain their original asynchronous cleanup and caller-umask creation modes.
      if (isPrivate) await cleanup;
      else pendingCleanups.push(cleanup);
    }
    if (captureHostDir) {
      pendingCleanups.push(
        rm(captureHostDir, { recursive: true, force: true }).catch((err: unknown) => {
          log.warn({ err, captureHostDir }, 'failed to cleanup capture dir');
        }),
      );
    }
    if (gateway) {
      pendingCleanups.push(
        gateway.cleanup().catch((err: unknown) => {
          log.warn({ err }, 'egress gateway cleanup failed');
        }),
      );
    }
    // An owned run does not return while its directories are still being removed.
    if (resources) await Promise.allSettled(pendingCleanups);
    // Cleanup must preserve the run's outcome and cannot skip other teardown.
    // Boot reaping is the backstop if this private file cannot be removed now.
    if (planSnapshot)
      await planSnapshot.remove().catch((err: unknown) => {
        log.error({ err }, 'failed to remove plan chat snapshot; worker boot will retry');
      });
  }
}

/** The sandbox's PRIMARY network, which governs internet egress per policy:
 *  allowlist / none-with-egress → the squid gateway net; full → default bridge;
 *  none-without-egress → SANDBOX_NETWORK itself (Docker forbids a 2nd network on
 *  a 'none'-mode container, so the internal api net IS the sole network — api
 *  access, no internet). The internal api net is attached as a 2nd NIC in every
 *  case EXCEPT that last one (see resolveApiConnectNetworks). */
function resolveDockerNetwork(
  policy: CliNetworkPolicy | null,
  gateway: EgressGateway | null,
): string | undefined {
  if (gateway) return gateway.networkName; // allowlist: squid egress (proxied internet)
  if (policy?.mode === 'none') return process.env.SANDBOX_NETWORK || 'none';
  return undefined; // 'full' / null: default bridge (NAT internet)
}

/** The internal api-only network attached as a SECOND NIC so the sandbox can
 *  reach rag_search's API target regardless of its internet policy — postgres/
 *  redis are NOT on it. Skipped only for a gateway-less 'none' run, where
 *  SANDBOX_NETWORK is already the sole (primary) network; a gatewayed 'none'
 *  (CLI egress domains set) attaches it as a second NIC like every other policy.
 *  Also empty when SANDBOX_NETWORK is unset. */
function resolveApiConnectNetworks(
  policy: CliNetworkPolicy | null,
  gateway: EgressGateway | null,
  attachModels: boolean,
): string[] {
  const sandboxNet = process.env.SANDBOX_NETWORK;
  const modelsNet = process.env.SANDBOX_MODELS_NETWORK;
  // Gateway-less 'none' makes SANDBOX_NETWORK the sole PRIMARY network (see
  // resolveDockerNetwork), so it is not re-added here as a 2nd NIC. If
  // SANDBOX_NETWORK is also unset the primary is literally 'none' and Docker
  // forbids attaching any further network.
  const noneNoGateway = policy?.mode === 'none' && !gateway;
  const primaryIsNone = noneNoGateway && !sandboxNet;
  const nets: string[] = [];
  if (sandboxNet && !noneNoGateway) nets.push(sandboxNet);
  // Ollama-backed CLIs (ANTHROPIC_BASE_URL → in-stack daemon) also join the
  // models network so they can reach http://ollama:11434 directly.
  if (attachModels && modelsNet && !primaryIsNone) nets.push(modelsNet);
  return nets;
}

/** The bypass list is built HERE rather than by the caller because this function overwrites
 *  any NO_PROXY already in `spec.env` — an upstream value would be silently dropped. */
function mergeProxyEnv(
  base: Record<string, string> | undefined,
  gateway: Pick<EgressGateway, 'proxyUrl'> | null,
  modelsHost: string | null,
  extraNoProxyHosts: string[],
): Record<string, string> | undefined {
  if (!gateway) return base;
  const proxyUrl = gateway.proxyUrl;
  // `api` is reached directly over the internal sandbox<->API network, never via
  // the squid proxy (which only allows the user's allowlisted domains). An
  // in-stack Ollama host is likewise reached directly over the models network.
  // The thinking-disable proxy is an internal sandbox-network hostname (like
  // `api`), reached directly — never via the squid allowlist proxy.
  const noProxyHosts = [
    'localhost',
    '127.0.0.1',
    '::1',
    'api',
    OLLAMA_THINKING_PROXY_HOST,
    // Same shape as the thinking proxy: an internal sandbox-network hostname the
    // claude binary must reach directly. It forwards to openrouter.ai itself, so
    // the user's egress allowlist still governs what actually leaves the stack.
    OPENROUTER_COMPAT_PROXY_HOST,
  ];
  if (modelsHost) noProxyHosts.push(modelsHost);
  // The task's own runtime: an internal hostname on the sandbox network, same shape as the
  // two proxies above. Asked of squid it would be denied — the allow-set covers the user's
  // external domains, and this host is not one of them.
  noProxyHosts.push(...extraNoProxyHosts);
  const noProxy = [...new Set(noProxyHosts)].join(',');
  return {
    ...(base ?? {}),
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

function normalizeWrapperContent(content: string): string {
  const withShebang = content.startsWith('#!') ? content : `#!/bin/bash\n${content}`;
  return withShebang.endsWith('\n') ? withShebang : `${withShebang}\n`;
}

/** Names added at the runner's final proxy merge. Conservatively reserve them even without
 * a gateway; values are irrelevant to projection. npm-cache/app-reach must be composed by caller. */
export function finalSandboxEnvironmentNames(base: Record<string, string>): Record<string, string> {
  return mergeProxyEnv(base, { proxyUrl: '' }, null, []) ?? base;
}
