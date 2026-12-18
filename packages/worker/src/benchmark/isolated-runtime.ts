import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import type { MonotonicDeadline } from '../cli-executor/execution-control.js';
import { OWNED_KILL_GRACE_MS } from '../sandbox/owned-container.js';
import { spawnAndCollect } from '../sandbox/docker-runner.js';
import {
  CHILD_ENV_KEYS,
  CHILD_READY_KIND,
  CHILD_REFUSED_KIND,
  isScopeRepoRoot,
  parseFrameLine,
  type ReadyFrame,
} from './child-protocol.js';
import {
  HARNESS_ENV_ALLOWLIST,
  ResourceRefusal,
  assertBenchmarkInstall,
  assertEndpoint,
  assertHarnessEnv,
  type EndpointPolicy,
} from './resource-guards.js';

/** Controller side of the isolated observation runtime. Never reads process.env. */

export { CHILD_ENV_KEYS };

const DEFAULT_PATH = '/usr/local/bin:/usr/bin:/bin';
const DEFAULT_LANG = 'C.UTF-8';
const STDERR_TAIL_BYTES = 4096;
const MAX_CHILD_OUTPUT_BYTES = 1024 * 1024;

export interface ChildEnvInput {
  installId: string;
  liveInstallId: string;
  home: string;
  databaseUrl: string;
  redisUrl: string;
  path?: string;
  lang?: string;
  dockerConfig?: string;
  repoStorageRoot?: string;
  settings?: Record<string, string>;
}

/** The whole child environment, built from explicit keys only. */
export function buildChildEnv(input: ChildEnvInput): Record<string, string> {
  assertBenchmarkInstall(input.installId, input.liveInstallId);
  if (!isAbsolute(input.home) || resolve(input.home) === '/') {
    throw new ResourceRefusal('env_poison', 'the private home must be an absolute non-root path');
  }
  if (input.dockerConfig !== undefined) {
    const rel = relative(resolve(input.home), resolve(input.dockerConfig));
    if (!isAbsolute(input.dockerConfig) || rel.startsWith('..') || isAbsolute(rel)) {
      throw new ResourceRefusal('env_poison', 'the docker config must lie inside the private home');
    }
  }
  if (input.repoStorageRoot !== undefined && !isScopeRepoRoot(input.home, input.repoStorageRoot)) {
    throw new ResourceRefusal(
      'env_poison',
      'the repository root must be the scope repos directory',
    );
  }
  const settings = input.settings ?? {};
  assertHarnessEnv(settings);
  for (const key of Object.keys(settings)) {
    if ((CHILD_ENV_KEYS as readonly string[]).includes(key)) {
      throw new ResourceRefusal('env_poison', `${key} collides with an infrastructure key`);
    }
  }
  return {
    PATH: input.path ?? DEFAULT_PATH,
    LANG: input.lang ?? DEFAULT_LANG,
    HOME: input.home,
    HAIVE_INSTALL_ID: input.installId,
    DATABASE_URL: input.databaseUrl,
    REDIS_URL: input.redisUrl,
    ...(input.dockerConfig !== undefined ? { DOCKER_CONFIG: input.dockerConfig } : {}),
    ...(input.repoStorageRoot !== undefined ? { REPO_STORAGE_ROOT: input.repoStorageRoot } : {}),
    ...settings,
  };
}

declare const PREPARED: unique symbol;
/** The output of prepareChildEnv: the only env launchObservationChild accepts. */
export type PreparedChildEnv = Readonly<Record<string, string>> & { readonly [PREPARED]: true };

interface EndpointPolicies {
  database: EndpointPolicy;
  redis: EndpointPolicy;
}

const prepared = new WeakMap<
  object,
  { installId: string; liveInstallId: string; policyDigest: string }
>();

const policyDigest = (endpoints: EndpointPolicies): string => {
  const one = (p: EndpointPolicy) => ({
    forbidden: p.forbidden.map((f) => `${f.host}:${f.port}`).sort(),
    allow: p.allow
      ? { database: p.allow.database ?? null, host: p.allow.host, port: p.allow.port }
      : null,
  });
  return createHash('sha256')
    .update(JSON.stringify({ database: one(endpoints.database), redis: one(endpoints.redis) }))
    .digest('hex');
};

/** Same refusals as buildChildEnv, plus the endpoint rules for both URLs. */
export async function prepareChildEnv(
  input: ChildEnvInput & { endpoints: EndpointPolicies },
): Promise<PreparedChildEnv> {
  const env = buildChildEnv(input);
  await assertEndpoint(input.databaseUrl, input.endpoints.database);
  await assertEndpoint(input.redisUrl, input.endpoints.redis);
  const frozen = Object.freeze({ ...env }) as PreparedChildEnv;
  prepared.set(frozen, {
    installId: input.installId,
    liveInstallId: input.liveInstallId,
    policyDigest: policyDigest(input.endpoints),
  });
  return frozen;
}

export interface ObservationDeadlines {
  total: MonotonicDeadline;
  ready: MonotonicDeadline;
  run: MonotonicDeadline;
  cleanup: MonotonicDeadline;
}

/** One monotonic clock; `cleanupMs` is kept at the end so teardown has its own bound. */
export function planObservationDeadlines(input: {
  totalMs: number;
  readyMs: number;
  cleanupMs: number;
  now?: () => number;
}): ObservationDeadlines {
  const { totalMs, readyMs, cleanupMs } = input;
  for (const [name, value] of [
    ['totalMs', totalMs],
    ['readyMs', readyMs],
    ['cleanupMs', cleanupMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
  if (cleanupMs >= totalMs) throw new Error('cleanupMs must be smaller than totalMs');
  if (readyMs >= totalMs - cleanupMs) {
    throw new Error('readyMs must end before the run phase (totalMs - cleanupMs)');
  }
  const now = input.now ?? (() => performance.now());
  const start = now();
  const at = (atMs: number): MonotonicDeadline => ({ atMs, now });
  return {
    total: at(start + totalMs),
    ready: at(start + readyMs),
    run: at(start + totalMs - cleanupMs),
    cleanup: at(start + totalMs),
  };
}

export type ChildLaunchErrorCode =
  'child_refused' | 'child_ready_timeout' | 'child_exited' | 'child_ready_mismatch';

export class ChildLaunchError extends Error {
  readonly code: ChildLaunchErrorCode;
  readonly detail?: string;
  constructor(code: ChildLaunchErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'ChildLaunchError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

export interface ChildResult {
  exitCode: number | null;
  timedOut: boolean;
  stderrTail: string;
}

export interface LaunchInput {
  installId: string;
  liveInstallId: string;
  entry: string;
  loader?: 'tsx';
  env: PreparedChildEnv;
  endpoints: EndpointPolicies;
  launchConfig: unknown;
  deadlines: { ready: MonotonicDeadline; run: MonotonicDeadline };
  signal?: AbortSignal;
  killGraceMs?: number;
  collect?: typeof spawnAndCollect;
}

export interface LaunchedChild {
  ready: Promise<ReadyFrame>;
  result: Promise<ChildResult>;
  stop(): Promise<ChildResult>;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v !== '';

function validateReady(frame: Record<string, unknown>, installId: string): ReadyFrame {
  const node = frame.node as Record<string, unknown> | undefined;
  const ok =
    frame.installId === installId &&
    typeof frame.pid === 'number' &&
    typeof node === 'object' &&
    node !== null &&
    isNonEmptyString(node.version) &&
    isNonEmptyString(node.platform) &&
    isNonEmptyString(node.arch);
  if (!ok) throw new ChildLaunchError('child_ready_mismatch', 'the ready frame does not match');
  return frame as ReadyFrame;
}

export function launchObservationChild(input: LaunchInput): LaunchedChild {
  assertBenchmarkInstall(input.installId, input.liveInstallId);
  if (!isAbsolute(input.entry)) {
    throw new ResourceRefusal('env_poison', 'the child entry must be an absolute path');
  }
  const allowed: readonly string[] = [...CHILD_ENV_KEYS, ...HARNESS_ENV_ALLOWLIST];
  for (const key of Object.keys(input.env)) {
    if (!allowed.includes(key)) {
      throw new ResourceRefusal(
        'env_poison',
        `${key.toUpperCase()} is not allowed in the child env`,
      );
    }
  }
  if (input.env.HAIVE_INSTALL_ID !== input.installId) {
    throw new ResourceRefusal('identity_invalid', 'the child env names another install');
  }
  const record = prepared.get(input.env);
  if (
    !record ||
    record.installId !== input.installId ||
    record.liveInstallId !== input.liveInstallId ||
    record.policyDigest !== policyDigest(input.endpoints)
  ) {
    throw new ResourceRefusal(
      'env_poison',
      'the child env was not prepared for this install and endpoint policy',
    );
  }

  const collect = input.collect ?? spawnAndCollect;
  const killGraceMs = input.killGraceMs ?? OWNED_KILL_GRACE_MS;
  const own = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, own.signal]) : own.signal;
  const args = [...(input.loader === 'tsx' ? ['--import', 'tsx'] : []), input.entry];
  let stdin: NodeJS.WritableStream | undefined;
  let buffered = '';
  let frameSettled = false;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectReady: (e: ChildLaunchError) => void = () => {};
  let resolveReady: (f: ReadyFrame) => void = () => {};
  const ready = new Promise<ReadyFrame>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => {});
  const settleReady = (fn: () => void): void => {
    if (frameSettled) return;
    frameSettled = true;
    clearTimeout(readyTimer);
    fn();
  };

  const onLine = (line: string): void => {
    const frame = parseFrameLine(line);
    if (!frame) return;
    if (frame.kind === CHILD_REFUSED_KIND) {
      settleReady(() =>
        rejectReady(
          new ChildLaunchError(
            'child_refused',
            typeof frame.code === 'string' ? frame.code : undefined,
          ),
        ),
      );
    } else if (frame.kind === CHILD_READY_KIND) {
      let valid: ReadyFrame | undefined;
      let failure: ChildLaunchError | undefined;
      try {
        valid = validateReady(frame, input.installId);
      } catch (e) {
        failure = e as ChildLaunchError;
      }
      settleReady(() => (valid ? resolveReady(valid) : rejectReady(failure!)));
      if (failure) void stop();
    }
  };
  const onChunk = (chunk: string): void => {
    buffered += chunk;
    let at: number;
    while ((at = buffered.indexOf('\n')) >= 0) {
      onLine(buffered.slice(0, at));
      buffered = buffered.slice(at + 1);
    }
  };

  const remainingRun = Math.max(0, input.deadlines.run.atMs - input.deadlines.run.now());
  let collected: ReturnType<typeof spawnAndCollect>;
  try {
    collected = collect(process.execPath, args, {
      timeoutMs: remainingRun,
      deadline: input.deadlines.run,
      maxOutputBytes: MAX_CHILD_OUTPUT_BYTES,
      interactive: true,
      stdinInitial: `${JSON.stringify(input.launchConfig)}\n`,
      signal,
      supervision: { installId: input.installId, commandEnv: input.env, killGraceMs },
      onStdinWritable: (w) => {
        stdin = w;
      },
      onStdoutChunk: onChunk,
    });
  } catch (e) {
    collected = Promise.reject(e);
  }
  const result: Promise<ChildResult> = collected.then(
    (r) => ({
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      stderrTail: r.stderr.slice(-STDERR_TAIL_BYTES),
    }),
    () => ({ exitCode: null, timedOut: false, stderrTail: '' }),
  );
  void result.then((r) =>
    settleReady(() =>
      rejectReady(new ChildLaunchError('child_exited', `exit ${r.exitCode ?? 'signal'}`)),
    ),
  );

  let stopping: Promise<ChildResult> | undefined;
  const stop = (): Promise<ChildResult> => {
    stopping ??= (async () => {
      try {
        stdin?.end();
      } catch {
        /* input already closed */
      }
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const exited = await Promise.race([
        result.then(() => true),
        new Promise<boolean>((res) => {
          graceTimer = setTimeout(() => res(false), killGraceMs);
        }),
      ]);
      clearTimeout(graceTimer);
      if (!exited) own.abort();
      return result;
    })();
    return stopping;
  };

  readyTimer = setTimeout(
    () => {
      settleReady(() => rejectReady(new ChildLaunchError('child_ready_timeout')));
      void stop();
    },
    Math.max(0, input.deadlines.ready.atMs - input.deadlines.ready.now()),
  );
  void result.then(() => clearTimeout(readyTimer));

  return { ready, result, stop };
}
