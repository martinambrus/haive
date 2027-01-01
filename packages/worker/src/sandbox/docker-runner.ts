import { toolFailureDetails } from '../tool-output-error.js';
import { OWNED_KILL_GRACE_MS, runOwnedContainer } from './owned-container.js';
import type { ExecutionControl, OwnedCleanupEvidence } from '../cli-executor/execution-control.js';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { mkdirSync, createWriteStream, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CONTAINER_FAMILY,
  containerName,
  installLabel,
  logger,
  SECRET_LIKE_ENV_NAME,
} from '@haive/shared';

export interface DockerBuildOpts {
  contextDir: string;
  dockerfilePath?: string;
  tag: string;
  buildArgs?: Record<string, string>;
  labels?: Record<string, string>;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  signal?: AbortSignal;
}

export interface DockerBuildResult {
  exitCode: number | null;
  imageTag: string;
  imageId: string | null;
  durationMs: number;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export interface DockerVolumeMount {
  source: string;
  target: string;
  readOnly?: boolean;
  subpath?: string;
  /** `'auth'` marks a CLI auth volume — a persistent volume holding the CLI's own credentials and
   *  config. Nothing may be bind-mounted at a path INSIDE one: Docker materialises the missing
   *  mount target in the volume as a root-owned stub that outlives the container, and the mount
   *  hides whatever the real file held. runInSandbox enforces it. Left unset for the repo mount,
   *  where nesting is how secret masking works. */
  kind?: 'auth';
  /** Render an empty in-memory tmpfs AT `target` instead of a bind or volume mount, so the
   *  container sees a directory with nothing in it. `source` has no meaning for this form and
   *  is ignored — pass `''`, since a tmpfs has no host side. A tmpfs is writable (mode 1777)
   *  unless `readOnly` is set, and nothing written to one survives the container. */
  tmpfs?: true;
  /** Size cap in bytes for a tmpfs mount; rendered as `tmpfs-size` only when set. */
  tmpfsSizeBytes?: number;
  /** A tmpfs the given user owns and can execute from (docker's default is noexec). */
  tmpfsExec?: { uid: number; gid: number };
  /** The agent container gets a private writable copy: the volume is mounted read-only and the
   *  copy is discarded at exit. Only runInSandbox honours it; a helper calling `run` keeps the
   *  volume as `readOnly` says. */
  privateCopy?: true;
  /** A Gemini summary starts with no MCP servers in its private settings copy. */
  emptyGeminiMcp?: true;
  /** These names must resolve to system settings, never to the inherited user definitions. */
  geminiMcpNames?: readonly string[];
  /** Codex agent copy links its rotating login into the shared credential subpath. */
  codexSharedCredentials?: true;
  /** Admission metadata only. expandPrivateCopies never passes this to Docker. */
  codexLogin?: import('./codex-credentials.js').CodexLogin;
}

export function tmpfsExecOptions(owner: { uid: number; gid: number }, sizeBytes?: number): string {
  const size = sizeBytes === undefined ? '' : `,size=${sizeBytes}`;
  return `exec,uid=${owner.uid},gid=${owner.gid},mode=0700${size}`;
}

/** Volume mount argv.
 *
 *  `volume-nocopy` is load-bearing on a subpath mount. Docker SEEDS an empty volume path from
 *  the image's directory at the same target and copies that directory's OWNERSHIP and mtime
 *  onto it — MEASURED, a scratch workspace the worker had chowned to 1000:1000 came back
 *  root:root carrying the image's own build timestamp, which left the sandbox user an
 *  unwritable CWD and surfaced minutes later as `MCP server failed to start: filesystem`.
 *  Nothing is lost by refusing the copy: the image's `/haive/workdir` is empty, so it only ever
 *  transferred metadata. Inert for a repository, whose tree is never empty. */
export function buildMountArgs(mounts: readonly DockerVolumeMount[]): string[] {
  const args: string[] = [];
  for (const m of mounts) {
    // Before the subpath/bind split on purpose: a tmpfs entry carries no source, and the bind
    // branch would render one as `-v :<target>`, which docker rejects.
    if (m.tmpfs && m.tmpfsExec) {
      args.push('--tmpfs', `${m.target}:${tmpfsExecOptions(m.tmpfsExec, m.tmpfsSizeBytes)}`);
    } else if (m.tmpfs) {
      const parts = ['type=tmpfs', `destination=${m.target}`];
      if (m.readOnly) parts.push('readonly');
      if (m.tmpfsSizeBytes !== undefined) parts.push(`tmpfs-size=${m.tmpfsSizeBytes}`);
      args.push('--mount', parts.join(','));
    } else if (m.subpath) {
      const parts = [
        'type=volume',
        `source=${m.source}`,
        `destination=${m.target}`,
        `volume-subpath=${m.subpath}`,
        'volume-nocopy=true',
      ];
      if (m.readOnly) parts.push('readonly');
      args.push('--mount', parts.join(','));
    } else {
      const suffix = m.readOnly ? ':ro' : '';
      args.push('-v', `${m.source}:${m.target}${suffix}`);
    }
  }
  return args;
}

/** Names the docker client process reads for itself. A private value travels in that process's own
 *  environment, so one of these would redirect or reconfigure the client (daemon address, config
 *  and credential-helper lookup, TLS, PATH, proxy, ssh transport, loader) instead of reaching the
 *  container. Prefix and exact lists are the documented client environment plus the process-level
 *  names it inherits behaviour from; proxy names are matched without case. */
const DOCKER_CLIENT_ENV_PREFIX = /^(DOCKER_|XDG_|LD_)/;
const DOCKER_CLIENT_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
]);
const isDockerClientEnvName = (name: string): boolean =>
  DOCKER_CLIENT_ENV_PREFIX.test(name) || DOCKER_CLIENT_ENV_EXACT.has(name.toUpperCase());

export class DockerPrivateEnvRefusedError extends Error {
  readonly code = 'DOCKER_PRIVATE_ENV_REFUSED';
  constructor(readonly names: readonly string[]) {
    super(
      `Refused to start a container: ${names.join(', ')} would be passed privately but the docker client reads that name itself`,
    );
    this.name = 'DockerPrivateEnvRefusedError';
  }
}

/** The names whose values travel in the docker client's environment rather than its argv: every
 *  secret-like name, so a provider key cannot be leaked by a caller that forgot to mark it, plus
 *  the caller's own list. Refuses, before any spawn, a name the docker client reads itself. */
export function resolvePrivateEnvNames(
  env: Record<string, string> | undefined,
  explicit: readonly string[] | undefined,
): Set<string> {
  const names = new Set(explicit ?? []);
  for (const key of Object.keys(env ?? {})) if (SECRET_LIKE_ENV_NAME.test(key)) names.add(key);
  const refused = [...names].filter(isDockerClientEnvName);
  if (refused.length > 0) throw new DockerPrivateEnvRefusedError(refused);
  return names;
}

export interface DockerRunOpts extends ExecutionControl {
  image: string;
  cmd: string[];
  env?: Record<string, string>;
  /** Docker inherits these values by name from its client environment, never argv. */
  privateEnvNames?: readonly string[];
  mounts?: DockerVolumeMount[];
  workdir?: string;
  entrypoint?: string | null;
  network?: string;
  /** Read-only image filesystem, used by advisory interpreter probes. */
  readOnly?: boolean;
  /** `none` keeps a run that prints a secret out of the daemon's logs. */
  logDriver?: 'none';
  /** Image acquisition policy; probes only use already-inspected local images. */
  pull?: 'never' | 'missing' | 'always';
  capDrop?: string[];
  securityOpt?: string[];
  /** Optional combined stdout/stderr capture cap; exceeding it kills and removes the run. */
  maxOutputBytes?: number;
  /** Extra networks to attach AFTER create, before start (docker run takes only
   *  one --network). Triggers a create -> network connect -> start -a flow.
   *  Used to give the sandbox an internal api-only NIC regardless of its policy
   *  network. Empty/undefined keeps the plain `docker run` path. */
  connectNetworks?: string[];
  /** `--add-host` entries, each already formatted `hostname:ip`. Lets a sandbox dial the
   *  task's runtime by the hostname the app answers to, which is not in any DNS the
   *  container can see. Rides the shared flag list, so it applies to the plain `docker run`
   *  path and the create -> connect -> start path alike. */
  addHosts?: string[];
  /** Run container as this user (e.g. 'node', '1000:1000'). Omit for image default. */
  user?: string;
  /** Docker labels to attach. Used so cancel can find and kill containers by task id. */
  labels?: Record<string, string>;
  /** cgroup memory cap (MB): emits --memory + --memory-swap (equal, so swap is disabled
   *  and the sandbox OOM-kills instead of driving the host into swap). */
  memoryLimitMb?: number;
  /** cgroup CPU cap (millicores): emits --cpus. */
  cpuLimitMilli?: number;
  /** pid cap: emits --pids-limit. */
  pidsLimit?: number;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  signal?: AbortSignal;
  /** Interactive mode: open a writable stdin pipe (docker `-i`) instead of
   *  ignoring stdin, so a caller can stream input to the running container
   *  (mid-run steering). Default off keeps the one-shot `docker run` path. */
  interactive?: boolean;
  /** Written to the container's stdin immediately after start. Only used when
   *  interactive (e.g. the prompt as an NDJSON user-message). */
  stdinInitial?: string;
  /** The prompt, when it is too large to pass as an argument. Written once and
   *  the stream closed; see CliCommandSpec.stdinPrompt. */
  stdinPrompt?: string;
  /** Receives the writable attached to the container's stdin so the caller can
   *  inject more input mid-run. Only invoked when interactive. */
  onStdinWritable?: (writable: NodeJS.WritableStream) => void;
  /** Wraps the `docker create` call; null from it means nothing was created and nothing runs. Forces
   *  the create -> start flow, because `docker run` creates inside the call that outlives the run. */
  guardCreate?: (create: () => Promise<DockerRunResult>) => Promise<DockerRunResult | null>;
  /** Awaited after the container is created and its networks are connected, before `docker start`:
   *  the one point where Docker's own record of what was created can be read before the CLI runs.
   *  A rejection starts nothing and the container is removed. Owned (supervised) runs only. */
  beforeStart?: (container: { id: string; name: string }) => Promise<void>;
}

export interface DockerRunResult {
  /** Confirmed outcome of forced cleanup after a failed or interrupted client. */
  containerRemoval?: 'gone' | 'unknown';
  cleanup?: OwnedCleanupEvidence;
  clientClosed?: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
}

export interface DockerInspectResult {
  exists: boolean;
  imageId: string | null;
  /** The image's labels, when docker reported them. */
  labels?: Record<string, string>;
  /** Names only; image environment values never leave inspection. Undefined means unverifiable. */
  environmentNames?: string[];
}

export interface DockerRemoveResult {
  exitCode?: number | null;
  timedOut?: boolean;
  ok: boolean;
  stderr: string;
  error?: string;
}

export interface DockerVolumeOpResult {
  exitCode?: number | null;
  timedOut?: boolean;
  ok: boolean;
  stderr: string;
  error?: string;
}

// Docker has no distinct exit code for a busy volume. Only the explanation depends
// on its wording. Callers decide whether to retry from the operation result.
export function volumeRemovalReason(
  result: Pick<DockerVolumeOpResult, 'stderr' | 'timedOut'>,
): 'in use' | 'timed out' | 'failed' {
  if (result.timedOut) return 'timed out';
  return /\bin use\b/i.test(result.stderr) ? 'in use' : 'failed';
}

export interface DockerContainerCleanupResult {
  exitCode?: number | null;
  ok: boolean;
  removed: string[];
  stderr: string;
  error?: string;
}

type VolumeKind = 'auth' | 'editor';

export class VolumeLookupError extends Error {
  constructor(
    kind: VolumeKind,
    readonly exitCode: number | null,
    readonly timedOut: boolean,
  ) {
    super(`${kind} volume existence lookup failed`);
  }
}

export interface DockerRunner {
  build(opts: DockerBuildOpts): Promise<DockerBuildResult>;
  run(opts: DockerRunOpts): Promise<DockerRunResult>;
  inspect(tag: string): Promise<DockerInspectResult>;
  remove(ref: string, opts?: { force?: boolean }): Promise<DockerRemoveResult>;
  volumeCreate(
    name: string,
    labels?: Readonly<Record<string, string>>,
  ): Promise<DockerVolumeOpResult>;
  /** Missing label returns null; an inspect failure throws. */
  volumeLabel?(name: string, key: string, kind?: VolumeKind): Promise<string | null>;
  /** Strict callers require a successful listing to prove absence; lookup failures throw.
   * Other callers keep the historical best-effort inspect/false contract. */
  volumeExists(
    name: string,
    options?: { throwOnFailure?: boolean; kind?: VolumeKind },
  ): Promise<boolean>;
  /** Strict listing, rechecked by prefix because Docker name filters match substrings. */
  volumeList?(prefix: string): Promise<string[]>;
  volumeRemove(name: string): Promise<DockerVolumeOpResult>;
  /** Strict retirement prerequisite: any container can still pin/write the copy. */
  volumeHasContainers?(name: string): Promise<boolean>;
  /** Remove only non-running containers that still mount this volume. A worker killed
   *  between `docker create` and `docker start` can otherwise leave a Created helper
   *  container pinning an auth volume forever. Running containers are never selected. */
  removeStoppedContainersUsingVolume?(
    name: string,
    signal?: AbortSignal,
  ): Promise<DockerContainerCleanupResult>;
}

const DEFAULT_BUILD_TIMEOUT_MS = 30 * 60 * 1000;
/** Budget an invocation that names no timeout actually gets. Exported so the soft
 *  timeout winds a CLI down against the budget this runner will SIGKILL it on, not
 *  against a second copy of the number. */
export const DEFAULT_RUN_TIMEOUT_MS = 2 * 60 * 1000;

export async function spawnAndCollect(
  command: string,
  args: string[],
  opts: ExecutionControl & {
    timeoutMs: number;
    maxOutputBytes?: number;
    onStdoutChunk?: (chunk: string) => void;
    onStderrChunk?: (chunk: string) => void;
    signal?: AbortSignal;
    env?: Record<string, string>;
    /** Replaces process.env for this command, `env` merged on top; wins over `supervision.commandEnv`. */
    commandEnv?: Readonly<Record<string, string>>;
    interactive?: boolean;
    stdinInitial?: string;
    /** The prompt when it is too large for argv; written once, then stdin is
     *  closed. See CliCommandSpec.stdinPrompt. */
    stdinPrompt?: string;
    onStdinWritable?: (writable: NodeJS.WritableStream) => void;
  },
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
  clientClosed?: boolean;
}> {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let errorMessage: string | undefined;
    let outputBytes = 0;
    let outputLimited = false;
    let settled = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let closeBound: ReturnType<typeof setTimeout> | undefined;

    const interactive = opts.interactive === true;
    // A prompt delivered over stdin needs the pipe just as much as a steerable
    // run does, but for one write rather than a conversation.
    const needsStdin = interactive || typeof opts.stdinPrompt === 'string';
    const commandEnv = opts.commandEnv ?? opts.supervision?.commandEnv;
    const child = spawn(command, args, {
      stdio: [needsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: commandEnv ? { ...commandEnv, ...opts.env } : { ...process.env, ...opts.env },
      ...(opts.supervision ? { detached: true } : {}),
    });
    if (opts.onLifecycle)
      child.stdin?.once('finish', () => opts.onLifecycle?.({ type: 'stdin-closed' }));
    const written = (error?: Error | null) => {
      if (!error) opts.onLifecycle?.({ type: 'stdin-written' });
    };

    if (!interactive && typeof opts.stdinPrompt === 'string' && child.stdin) {
      child.stdin.on('error', () => {});
      // Written and CLOSED. Without the end() the CLI waits for more input and
      // the run dies on its timeout instead — which reads as a slow model rather
      // than a wiring mistake, so it is the one part of this worth stating.
      if (opts.onLifecycle) child.stdin.end(opts.stdinPrompt, written);
      else child.stdin.end(opts.stdinPrompt);
    }

    if (interactive && child.stdin) {
      // Swallow EPIPE: stdin can close (container exits, or we end it on the
      // result latch) while a steer write is in flight; an unhandled 'error'
      // on the stdin stream would crash the worker process.
      child.stdin.on('error', () => {});
      if (opts.stdinInitial) {
        if (opts.onLifecycle) child.stdin.write(opts.stdinInitial, written);
        else child.stdin.write(opts.stdinInitial);
      }
      opts.onStdinWritable?.(child.stdin);
    }

    const kill = (signal: NodeJS.Signals) => {
      if (opts.supervision && child.pid) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      } else child.kill(signal);
    };
    const stop = () => {
      if (opts.supervision && child.stdin?.writable) {
        try {
          child.stdin.end();
        } catch {
          /* input already closed */
        }
      }
      kill('SIGTERM');
      if (!opts.supervision || escalation) return;
      const grace = opts.supervision.killGraceMs ?? OWNED_KILL_GRACE_MS;
      escalation = setTimeout(() => {
        kill('SIGKILL');
        closeBound = setTimeout(() => finish(null, false), grace);
      }, grace);
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        opts.onLifecycle?.({ type: 'deadline' });
        if (opts.supervision) stop();
        else child.kill('SIGKILL');
      },
      Math.max(
        0,
        Math.min(
          opts.timeoutMs,
          opts.deadline ? opts.deadline.atMs - opts.deadline.now() : Infinity,
        ),
      ),
    );

    const abortHandler = (): void => {
      opts.onLifecycle?.({ type: 'cancel' });
      stop();
    };
    if (opts.signal) {
      if (opts.signal.aborted) abortHandler();
      else opts.signal.addEventListener('abort', abortHandler, { once: true });
    }

    // Stateful UTF-8 decoders preserve multi-byte sequences across chunk boundaries.
    // Plain Buffer.toString('utf8') on partial chunks emits U+FFFD replacement chars
    // which corrupt downstream JSON parsing of stream-json events.
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    // Optional raw-byte capture for debugging stream-json corruption. Writes
    // unprocessed Buffer chunks to <DEBUG_CLI_STREAM_DIR>/<uuid>.bin so we can
    // inspect what claude binary actually wrote vs. what we stored.
    let debugStream: WriteStream | null = null;
    const debugDir = process.env.DEBUG_CLI_STREAM_DIR;
    if (debugDir && command === 'docker' && args[0] === 'run') {
      try {
        mkdirSync(debugDir, { recursive: true });
        const path = join(debugDir, `${Date.now()}_${randomUUID()}.bin`);
        debugStream = createWriteStream(path);
        debugStream.write(`# command: ${command} ${args.slice(0, 4).join(' ')}\n`);
      } catch {
        debugStream = null;
      }
    }

    // stdout/stderr are always 'pipe' (positions 1,2), so never null; the
    // optional chaining only satisfies the widened ChildProcess type that the
    // computed stdio array (vs a literal) infers.
    const withinOutputLimit = (chunk: Buffer): boolean => {
      if (outputLimited) return false;
      outputBytes += chunk.length;
      if (opts.maxOutputBytes !== undefined && outputBytes > opts.maxOutputBytes) {
        outputLimited = true;
        errorMessage = 'Docker output exceeded capture limit';
        opts.onLifecycle?.({ type: 'overflow' });
        child.kill('SIGKILL');
        return false;
      }
      return true;
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      opts.onOutputBytes?.('stdout', chunk);
      if (opts.supervision && opts.signal?.aborted) return;
      if (!withinOutputLimit(chunk)) return;
      if (debugStream) debugStream.write(chunk);
      const text = stdoutDecoder.write(chunk);
      if (text) {
        stdout += text;
        opts.onStdoutChunk?.(text);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      opts.onOutputBytes?.('stderr', chunk);
      if (opts.supervision && opts.signal?.aborted) return;
      if (!withinOutputLimit(chunk)) return;
      const text = stderrDecoder.write(chunk);
      if (text) {
        stderr += text;
        opts.onStderrChunk?.(text);
      }
    });
    child.on('error', (err) => {
      errorMessage = err.message;
    });
    const finish = (code: number | null, closed = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(escalation);
      clearTimeout(closeBound);
      if (closed) opts.onLifecycle?.({ type: 'exit', exitCode: code, timedOut });
      if (opts.signal) opts.signal.removeEventListener('abort', abortHandler);
      const tail = stdoutDecoder.end();
      if (tail && !outputLimited) {
        stdout += tail;
        opts.onStdoutChunk?.(tail);
      }
      const stderrTail = stderrDecoder.end();
      if (stderrTail && !outputLimited) {
        stderr += stderrTail;
        opts.onStderrChunk?.(stderrTail);
      }
      if (debugStream) debugStream.end();
      resolve({
        exitCode: code,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
        error: errorMessage,
        ...(opts.supervision ? { clientClosed: closed } : {}),
      });
    };
    child.on('close', (code) => finish(code));
  });
}

/** Read Labels from the whole config: Docker templates reject a missing Labels map key. */
function parseImageLabels(json: string): Record<string, string> {
  try {
    const config: unknown = JSON.parse(json);
    const parsed =
      config && typeof config === 'object' && !Array.isArray(config)
        ? (config as Record<string, unknown>).Labels
        : undefined;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}

export const defaultDockerRunner: DockerRunner = {
  async build(opts) {
    // --progress=plain emits flat newline-delimited output. Without it docker
    // CLI defaults to a TTY-aware progress writer that occasionally stalls
    // when piped into a non-TTY child stdio (the worker spawn case): verbose
    // dpkg output (e.g. apt-installing nano on a slow mirror) overflows the
    // pipe and the build hangs with no exit. Plain mode avoids the issue.
    // Dangling images lose their repository name but retain build labels for the reaper.
    const args = ['build', '--progress=plain', '--label', installLabel(), '-t', opts.tag];
    for (const [key, value] of Object.entries(opts.labels ?? {})) {
      args.push('--label', `${key}=${value}`);
    }
    if (opts.dockerfilePath) {
      args.push('-f', opts.dockerfilePath);
    }
    if (opts.buildArgs) {
      for (const [key, value] of Object.entries(opts.buildArgs)) {
        args.push('--build-arg', `${key}=${value}`);
      }
    }
    args.push(opts.contextDir);
    const result = await spawnAndCollect('docker', args, {
      timeoutMs: opts.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
      onStdoutChunk: opts.onStdoutChunk,
      onStderrChunk: opts.onStderrChunk,
      signal: opts.signal,
    });
    let imageId: string | null = null;
    if (result.exitCode === 0) {
      const inspect = await spawnAndCollect(
        'docker',
        ['image', 'inspect', '--format', '{{.Id}}', opts.tag],
        { timeoutMs: 15_000 },
      );
      if (inspect.exitCode === 0) {
        imageId = inspect.stdout.trim() || null;
      }
    }
    return {
      exitCode: result.exitCode,
      imageTag: opts.tag,
      imageId,
      durationMs: result.durationMs,
      stderr: result.stderr,
      timedOut: result.timedOut,
      error: result.error,
    };
  },

  async inspect(tag) {
    const result = await spawnAndCollect(
      'docker',
      ['image', 'inspect', '--format', '{{.Id}}|{{json .Config}}', tag],
      { timeoutMs: 15_000 },
    );
    if (result.exitCode === 0) {
      const out = result.stdout.trim();
      const bar = out.indexOf('|');
      const id = bar === -1 ? out : out.slice(0, bar);
      return {
        exists: true,
        imageId: id || null,
        labels: bar === -1 ? {} : parseImageLabels(out.slice(bar + 1)),
        environmentNames: bar === -1 ? undefined : imageEnvironmentNames(out.slice(bar + 1)),
      };
    }
    return { exists: false, imageId: null };
  },

  async remove(ref, opts) {
    const args = ['image', 'rm', ...(opts?.force === false ? [] : ['--force']), ref];
    const result = await spawnAndCollect('docker', args, {
      timeoutMs: 30_000,
    });
    return {
      ok: result.exitCode === 0,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      stderr: result.stderr,
      error: result.error,
    };
  },

  async run(opts) {
    if (opts.deadline && !opts.supervision)
      throw new Error('Docker deadlines require explicit owned supervision');
    if (opts.beforeStart && !opts.supervision)
      throw new Error('Docker beforeStart requires explicit owned supervision');
    const name = containerName(CONTAINER_FAMILY.cli, randomUUID());
    // Every container this install creates carries its install label, because the reapers select
    // by LABEL far more often than by name — and `haive.task.id` is identical in every install.
    const flagArgs: string[] = [
      '--label',
      installLabel(opts.supervision ? { HAIVE_INSTALL_ID: opts.supervision.installId } : undefined),
    ];
    if (opts.labels) {
      for (const [k, v] of Object.entries(opts.labels)) {
        flagArgs.push('--label', `${k}=${v}`);
      }
    }
    if (opts.readOnly) flagArgs.push('--read-only');
    if (opts.logDriver) flagArgs.push('--log-driver', opts.logDriver);
    if (opts.pull) flagArgs.push('--pull', opts.pull);
    for (const capability of opts.capDrop ?? []) flagArgs.push('--cap-drop', capability);
    for (const security of opts.securityOpt ?? []) flagArgs.push('--security-opt', security);
    if (opts.user) flagArgs.push('--user', opts.user);
    if (opts.workdir) flagArgs.push('-w', opts.workdir);
    if (opts.network) flagArgs.push('--network', opts.network);
    for (const entry of opts.addHosts ?? []) flagArgs.push('--add-host', entry);
    if (opts.entrypoint !== undefined) {
      flagArgs.push('--entrypoint', opts.entrypoint ?? '');
    }
    const privateNames = resolvePrivateEnvNames(opts.env, opts.privateEnvNames);
    const privateEnv: Record<string, string> = Object.create(null);
    if (opts.env) {
      for (const [key, value] of Object.entries(opts.env)) {
        if (privateNames.has(key)) {
          flagArgs.push('-e', key);
          privateEnv[key] = value;
        } else flagArgs.push('-e', `${key}=${value}`);
      }
    }
    if (opts.mounts) flagArgs.push(...buildMountArgs(opts.mounts));

    // Per-container resource caps (machine-aware governor). --memory-swap == --memory
    // disables swap so the sandbox OOM-kills rather than driving the host into swap.
    if (opts.memoryLimitMb !== undefined) {
      flagArgs.push(
        '--memory',
        `${opts.memoryLimitMb}m`,
        '--memory-swap',
        `${opts.memoryLimitMb}m`,
      );
    }
    if (opts.cpuLimitMilli !== undefined) {
      flagArgs.push('--cpus', (opts.cpuLimitMilli / 1000).toFixed(3));
    }
    if (opts.pidsLimit !== undefined) {
      flagArgs.push('--pids-limit', String(opts.pidsLimit));
    }

    if (opts.supervision) {
      return runOwnedContainer(
        { ...opts, privateEnvNames: [...privateNames] },
        flagArgs,
        spawnAndCollect,
      );
    }

    // SIGKILL/SIGTERM on the docker CLI client doesn't propagate to the
    // dockerd-side container; --rm only fires when the container itself exits.
    // Force-remove by name when our wrapper killed the client (timedOut) or the
    // run returned no exit code (signal abort), or a setup step failed.
    const forceRemove = async (): Promise<'gone' | 'unknown'> => {
      try {
        const removed = await spawnAndCollect('docker', ['rm', '-f', name], { timeoutMs: 15_000 });
        return removed.exitCode === 0 && !removed.timedOut ? 'gone' : 'unknown';
      } catch {
        return 'unknown';
      }
    };

    // Attaching the container's stdin is needed by BOTH stdin users, not just
    // steering: `stdinPrompt` writes the prompt once and closes. Gating this on
    // `interactive` alone opened a node-side pipe into a container docker had
    // given no stdin, so the prompt was written into a stream nothing read and
    // the CLI sat waiting until the run timed out — a hang that looks like a slow
    // model. Every adapter that delivers a large prompt over stdin depends on it.
    const attachStdin = opts.interactive === true || typeof opts.stdinPrompt === 'string';

    // Plain path: a single `docker run`. `-i` keeps the container's stdin open
    // (no `-t`: NDJSON wants a clean pipe).
    if (!opts.connectNetworks?.length && !opts.guardCreate) {
      const runArgs = ['run', '--rm'];
      if (attachStdin) runArgs.push('-i');
      runArgs.push('--name', name, ...flagArgs, opts.image, ...opts.cmd);
      const result = await spawnAndCollect('docker', runArgs, {
        env: privateEnv,
        timeoutMs: opts.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
        maxOutputBytes: opts.maxOutputBytes,
        ...(opts.onOutputBytes ? { onOutputBytes: opts.onOutputBytes } : {}),
        ...(opts.onLifecycle ? { onLifecycle: opts.onLifecycle } : {}),
        onStdoutChunk: opts.onStdoutChunk,
        onStderrChunk: opts.onStderrChunk,
        signal: opts.signal,
        interactive: opts.interactive,
        stdinInitial: opts.stdinInitial,
        stdinPrompt: opts.stdinPrompt,
        onStdinWritable: opts.onStdinWritable,
      });
      if (result.timedOut || result.exitCode === null)
        return { ...result, containerRemoval: await forceRemove() };
      return result;
    }

    // Multi-network path: `docker run` takes only one --network, so a second NIC
    // (the internal api-only network) requires create -> network connect -> start
    // (mirrors the squid gateway in egress-gateway.ts).
    // `-i` on create is mandatory for stdin attach: `docker start -a` cannot
    // attach stdin to a container created without OpenStdin (Hole A).
    const createArgs = ['create', '--rm'];
    if (attachStdin) createArgs.push('-i');
    createArgs.push('--name', name, ...flagArgs, opts.image, ...opts.cmd);
    const createContainer = () =>
      spawnAndCollect('docker', createArgs, { timeoutMs: 30_000, env: privateEnv });
    let created;
    try {
      created = opts.guardCreate
        ? await opts.guardCreate(createContainer)
        : await createContainer();
    } catch (err) {
      await forceRemove();
      throw err;
    }
    if (!created) {
      const containerRemoval = await forceRemove();
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
        containerRemoval,
      };
    }
    if (created.exitCode !== 0) {
      return { ...created, containerRemoval: await forceRemove() };
    }
    for (const net of opts.connectNetworks ?? []) {
      const connected = await spawnAndCollect('docker', ['network', 'connect', net, name], {
        timeoutMs: 15_000,
      });
      if (connected.exitCode !== 0) {
        return { ...connected, containerRemoval: await forceRemove() };
      }
    }
    const startArgs = ['start', '--attach'];
    if (attachStdin) startArgs.push('--interactive');
    startArgs.push(name);
    const result = await spawnAndCollect('docker', startArgs, {
      timeoutMs: opts.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
      maxOutputBytes: opts.maxOutputBytes,
      ...(opts.onOutputBytes ? { onOutputBytes: opts.onOutputBytes } : {}),
      ...(opts.onLifecycle ? { onLifecycle: opts.onLifecycle } : {}),
      onStdoutChunk: opts.onStdoutChunk,
      onStderrChunk: opts.onStderrChunk,
      signal: opts.signal,
      interactive: opts.interactive,
      stdinInitial: opts.stdinInitial,
      stdinPrompt: opts.stdinPrompt,
      onStdinWritable: opts.onStdinWritable,
    });
    // An aborted `start --attach` client exits 0 while the container keeps running.
    if (result.timedOut || result.exitCode === null || opts.signal?.aborted)
      return { ...result, containerRemoval: await forceRemove() };
    return result;
  },

  async volumeCreate(name, labels = {}) {
    const args = Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
    const result = await spawnAndCollect('docker', ['volume', 'create', ...args, name], {
      timeoutMs: 15_000,
    });
    return {
      ok: result.exitCode === 0 && !result.timedOut,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      stderr: result.stderr,
      error: result.error,
    };
  },

  async volumeLabel(name, key, kind = 'auth') {
    const result = await spawnAndCollect(
      'docker',
      ['volume', 'inspect', '--format', '{{json .Labels}}', name],
      {
        timeoutMs: 15_000,
      },
    );
    if (result.exitCode !== 0) throw new Error(`${kind} volume label inspect failed`);
    const labels: unknown = JSON.parse(result.stdout);
    if (!labels || typeof labels !== 'object') return null;
    const value = (labels as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : null;
  },

  async volumeExists(name, options = {}) {
    // Inspect's exit 1 conflates not-found and daemon failures. A successful list
    // proves absence without interpreting Docker's human-readable error wording.
    const args = options.throwOnFailure
      ? ['volume', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}']
      : ['volume', 'inspect', name];
    const result = await spawnAndCollect('docker', args, {
      timeoutMs: 15_000,
    });
    if (options.throwOnFailure) {
      if (result.exitCode !== 0 || result.timedOut || result.error)
        throw new VolumeLookupError(options.kind ?? 'auth', result.exitCode, result.timedOut);
      return result.stdout.split(/\r?\n/).includes(name);
    }
    return result.exitCode === 0;
  },

  async volumeList(prefix) {
    const result = await spawnAndCollect(
      'docker',
      ['volume', 'ls', '-q', '--filter', `name=${prefix}`],
      { timeoutMs: 15_000 },
    );
    if (result.exitCode !== 0 || result.timedOut || result.error) {
      // A failed listing must stop the rollback sweep even when Docker returned no names.
      logger.warn(
        {
          ...toolFailureDetails(result),
          timedOut: result.timedOut,
        },
        'auth volume listing failed',
      );
      throw new Error('auth volume listing failed');
    }
    return result.stdout.split(/\r?\n/).filter((name) => name.startsWith(prefix));
  },

  async volumeRemove(name) {
    const result = await spawnAndCollect('docker', ['volume', 'rm', '--force', name], {
      timeoutMs: 30_000,
    });
    return {
      ok: result.exitCode === 0 && !result.timedOut,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      stderr: result.stderr,
      error: result.error,
    };
  },

  async volumeHasContainers(name) {
    const result = await spawnAndCollect('docker', ['ps', '-aq', '--filter', `volume=${name}`], {
      timeoutMs: 15_000,
    });
    if (result.exitCode !== 0 || result.timedOut || result.error)
      throw new Error('auth volume container lookup failed');
    return result.stdout.trim().length > 0;
  },

  async removeStoppedContainersUsingVolume(name, signal) {
    // Multiple values for one Docker filter are ORed. Deliberately exclude `running`,
    // `paused` and `restarting`: task completion can race its best-effort step-summary
    // invocation, and cleanup must never kill work that is still in flight.
    const listed = await spawnAndCollect(
      'docker',
      [
        'ps',
        '-aq',
        '--filter',
        `volume=${name}`,
        '--filter',
        'status=created',
        '--filter',
        'status=exited',
        '--filter',
        'status=dead',
      ],
      { timeoutMs: 15_000 },
    );
    if (listed.exitCode !== 0) {
      return {
        ok: false,
        removed: [],
        exitCode: listed.exitCode,
        stderr: listed.stderr,
        error: listed.error,
      };
    }
    const ids = listed.stdout.split(/\s+/).filter((id) => id.length > 0);
    if (ids.length === 0) return { ok: true, removed: [], exitCode: 0, stderr: '' };
    // No `-f`. The status filter selects stopped containers, but listing and removing are
    // two calls: a `created` helper can reach `running` in between, and `-f` would then kill
    // exactly the in-flight work the filter exists to spare. Plain `rm` refuses a running
    // container, so the daemon enforces that invariant instead of a stale snapshot. A `dead`
    // container may resist without force; it stays listed and the next sweep retries, which
    // is the cheaper failure — a leaked volume costs disk, a killed agent costs a task step.
    signal?.throwIfAborted();
    const removed = await spawnAndCollect('docker', ['rm', ...ids], {
      timeoutMs: 30_000,
    });
    return {
      ok: removed.exitCode === 0,
      removed: removed.exitCode === 0 ? ids : [],
      exitCode: removed.exitCode,
      stderr: removed.stderr,
      error: removed.error,
    };
  },
};

export function imageEnvironmentNames(configJson: string): string[] | undefined {
  try {
    const config = JSON.parse(configJson);
    if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
    if (config.Env == null) return [];
    if (
      !Array.isArray(config.Env) ||
      config.Env.some((e: unknown) => typeof e !== 'string' || e.indexOf('=') < 1)
    )
      return undefined;
    return config.Env.map((e: string) => e.slice(0, e.indexOf('=')));
  } catch {
    return undefined;
  }
}
