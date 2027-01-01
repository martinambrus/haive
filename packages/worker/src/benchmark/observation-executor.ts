import { createHash } from 'node:crypto';
import { dashPrefix } from '@haive/shared';
import { ensureDirNoFollow, writeFileNoFollow } from '@haive/shared/fs-safe';
import type { CliCommandSpec } from '../cli-adapters/types.js';
import type { OwnedCleanupEvidence } from '../cli-executor/execution-control.js';
import { executePreparedInvocation } from '../queues/cli-exec/invocation-kernel.js';
import { createSandboxSpawner } from '../queues/cli-exec/exec-core.js';
import { recheckInvocationToolchain } from '../queues/cli-exec/toolchain-audit.js';
import type {
  ExecutionOutcome,
  PreparedInvocationRuntime,
} from '../queues/cli-exec/invocation-contracts.js';
import { DockerPrivateEnvRefusedError, resolvePrivateEnvNames } from '../sandbox/docker-runner.js';
import { OWNED_CLEANUP_TIMEOUT_MS } from '../sandbox/owned-container.js';
import { ownedHelperRunner } from '../sandbox/owned-helper-runner.js';
import {
  assertOwnedSandboxResources,
  type OwnedContainerHooks,
  type OwnedSandboxResources,
} from '../sandbox/owned-resources.js';
import { SANDBOX_GID, SANDBOX_UID } from '../sandbox/sandbox-identity.js';
import { SANDBOX_WORKDIR } from '../sandbox/sandbox-runner.js';
import { wrapperWorkerRoot } from '../sandbox/wrapper-paths.js';
import {
  CHILD_OUTCOME_FILE,
  CHILD_OUT_DIR,
  CHILD_RAW_FILE,
  CHILD_RESULT_KIND,
  sealValuesOf,
  type ResultFile,
  type ResultFrame,
  type RunFrame,
} from './child-protocol.js';
import { assertEndpointAllowlisted } from './egress-endpoint.js';
import { EgressRefusal } from './egress-refusal.js';
import { ResourceRefusal } from './resource-guards.js';

export const MAX_RECORDED = 64;
const HARD_STOP_SLACK_MS = 1000;
const SEAL_READ_TIMEOUT_MS = 30_000;
const SEAL_READ_MAX_BYTES = 256 * 1024;
const SEAL_DIR = '/seal';
const COMMAND_ENV_KEYS = ['PATH', 'LANG', 'HOME', 'DOCKER_CONFIG'] as const;

export class NamePoolExhaustedError extends Error {
  readonly code = 'reservation_exhausted';
  constructor() {
    super('reservation_exhausted');
    this.name = 'NamePoolExhaustedError';
  }
}

/** `created` and `cleaned` are the OwnedContainerHooks methods, so their records read as `createdList` and `cleanedList`. */
export interface NamePool extends OwnedContainerHooks {
  readonly exhausted: boolean;
  readonly createdList: { name: string; id: string }[];
  readonly cleanedList: OwnedCleanupEvidence[];
}

class NamePoolImpl implements NamePool {
  exhausted = false;
  private cliTaken = false;
  private helperIndex = 0;
  private readonly createdRecords: { name: string; id: string }[] = [];
  private readonly cleanedRecords: OwnedCleanupEvidence[] = [];

  constructor(
    private readonly names: RunFrame['names'],
    private readonly maxRecorded: number,
  ) {}

  async reserve(role: string): Promise<string> {
    if (role === 'cli' && !this.cliTaken) {
      this.cliTaken = true;
      return this.names.cli;
    }
    if (role === 'helper' && this.helperIndex < this.names.helpers.length) {
      return this.names.helpers[this.helperIndex++]!;
    }
    this.exhausted = true;
    throw new NamePoolExhaustedError();
  }

  created(name: string, id: string): void {
    if (this.createdRecords.length < this.maxRecorded) this.createdRecords.push({ name, id });
  }

  cleaned(evidence: OwnedCleanupEvidence): void {
    if (this.cleanedRecords.length < this.maxRecorded) this.cleanedRecords.push({ ...evidence });
  }

  get createdList(): { name: string; id: string }[] {
    return this.createdRecords.map((c) => ({ ...c }));
  }

  get cleanedList(): OwnedCleanupEvidence[] {
    return this.cleanedRecords.map((c) => ({ ...c }));
  }
}

export function createNamePool(
  names: RunFrame['names'],
  limits: { maxRecorded?: number } = {},
): NamePool {
  return new NamePoolImpl(names, limits.maxRecorded ?? MAX_RECORDED);
}

export interface ExecutorContext {
  installId: string;
  liveInstallId: string;
  scopeDir: string;
  env: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  now?: () => number;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function specRefusal(spec: RunFrame['spec']): string | undefined {
  const { command, args, env } = spec;
  if (typeof command !== 'string' || command === '') return 'spec_invalid';
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) return 'spec_invalid';
  if (!isPlainObject(env) || Object.values(env).some((v) => typeof v !== 'string')) {
    return 'spec_invalid';
  }
  if (spec.steerable === true) return 'steerable_unsupported';
  return undefined;
}

const done = (status: ResultFrame['status'], code: string, pool?: NamePool): ResultFrame => ({
  kind: CHILD_RESULT_KIND,
  status,
  code,
  created: pool?.createdList ?? [],
  cleaned: pool?.cleanedList ?? [],
});

function mapFailure(error: unknown, pool: NamePool): ResultFrame {
  if (pool.exhausted) return done('refused', 'reservation_exhausted', pool);
  if (error instanceof ResourceRefusal) return done('refused', error.code, pool);
  if (error instanceof DockerPrivateEnvRefusedError) return done('refused', 'env_poison', pool);
  return done('failed', 'invocation_failed', pool);
}

const digest = (data: Buffer | string): ResultFile => {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
};

const OUTCOME_KEYS = [
  'exitCode',
  'rawOutput',
  'errorMessage',
  'tokenUsage',
  'requestUsage',
  'modelIdentity',
  'toolUsage',
  'codexAppServer',
  'transportPolicy',
  'transportPolicyRefusal',
  'streamErrorCode',
  'streamFailureClass',
] as const;

export function outcomeDocument(
  outcome: ExecutionOutcome,
  evidence: NonNullable<ExecutionOutcome['evidence']>,
): string {
  const doc: Record<string, unknown> = {};
  for (const key of OUTCOME_KEYS) if (outcome[key] !== undefined) doc[key] = outcome[key];
  doc.evidence = {
    ...evidence,
    raw: {
      ...evidence.raw,
      frames: evidence.raw.frames.map((f) => ({ stream: f.stream, length: f.bytes.length })),
    },
  };
  return JSON.stringify(doc);
}

/** Every lease value in the two forms a document can carry it: as bytes and JSON-escaped. */
function sealed(secrets: readonly string[], raw: Buffer, doc: string): boolean {
  const docBytes = Buffer.from(doc, 'utf8');
  for (const value of secrets) {
    const forms = [value, JSON.stringify(value).slice(1, -1)];
    for (const form of forms) {
      const needle = Buffer.from(form, 'utf8');
      if (raw.includes(needle) || docBytes.includes(needle)) return false;
    }
  }
  return true;
}

class SecretInOutputError extends Error {}

async function writeOutFiles(
  scopeDir: string,
  outcome: ExecutionOutcome,
  evidence: NonNullable<ExecutionOutcome['evidence']>,
  secrets: readonly string[],
): Promise<{ outcome: ResultFile; raw: ResultFile }> {
  const raw = Buffer.concat(evidence.raw.frames.map((f) => f.bytes));
  const doc = outcomeDocument(outcome, evidence);
  // Nothing is created before this: a hit leaves no file a later stage could copy out.
  if (!sealed(secrets, raw, doc)) throw new SecretInOutputError();
  await ensureDirNoFollow(scopeDir, CHILD_OUT_DIR, { mode: 0o700 });
  const options = { mode: 'create-exclusive', fileMode: 0o600 } as const;
  await writeFileNoFollow(scopeDir, `${CHILD_OUT_DIR}/${CHILD_RAW_FILE}`, raw, options);
  await writeFileNoFollow(scopeDir, `${CHILD_OUT_DIR}/${CHILD_OUTCOME_FILE}`, doc, options);
  return { outcome: digest(doc), raw: digest(raw) };
}

/** The login file as the run left it, since a CLI refreshes its token mid-run. Null when it cannot be
 *  read or sealed. The read has its own bound: the run's deadline may already be spent. */
async function readLeaseSeal(
  frame: RunFrame,
  read: NonNullable<RunFrame['leaseSealRead']>,
  resources: OwnedSandboxResources,
  pool: NamePool,
  supervision: Parameters<typeof ownedHelperRunner>[1]['supervision'],
): Promise<string[] | null> {
  const helper = ownedHelperRunner(
    {
      ...resources,
      containers: {
        reserve: async () => read.name,
        created: (name, id) => pool.created(name, id),
        cleaned: (evidence) => pool.cleaned(evidence),
      },
    },
    { supervision },
  );
  try {
    const antigravity = ['antigravity-oauth-token', 'antigravity-oauth-token-unified'].includes(
      read.file,
    );
    const command = antigravity
      ? [
          '-c',
          'set -e; for f do ' +
            'if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then exit 1; fi; ' +
            'if [ -f "$f" ]; then cat "$f"; printf "\\0"; fi; done',
          'sh',
          `${SEAL_DIR}/antigravity-oauth-token`,
          `${SEAL_DIR}/antigravity-oauth-token-unified`,
        ]
      : ['-c', '[ -f "$1" ] && [ ! -L "$1" ] && cat "$1"', 'sh', `${SEAL_DIR}/${read.file}`];
    const result = await helper.run({
      image: frame.image,
      entrypoint: 'sh',
      // The run could have left a link or a FIFO under the file's name.
      cmd: command,
      user: `${SANDBOX_UID}:${SANDBOX_GID}`,
      mounts: [{ source: frame.authMounts![0]!.source, target: SEAL_DIR, readOnly: true }],
      logDriver: 'none',
      timeoutMs: SEAL_READ_TIMEOUT_MS,
      maxOutputBytes: SEAL_READ_MAX_BYTES,
    });
    if (result.exitCode !== 0 || result.timedOut || result.error) return null;
    if (!antigravity) return sealValuesOf(result.stdout);
    const tokens = result.stdout.split('\0');
    if (tokens.pop() !== '') return null;
    const values: string[] = [];
    for (const token of tokens) {
      const sealed = sealValuesOf(token);
      if (!sealed) return null;
      values.push(...sealed);
    }
    return sealValuesOf(JSON.stringify(values));
  } catch {
    return null;
  }
}

/** Runs one prepared invocation through the shared kernel inside the owned sandbox. Never throws. */
export async function runBenchmarkInvocation(
  frame: RunFrame,
  ctx: ExecutorContext,
): Promise<ResultFrame> {
  const pool = createNamePool(frame.names);
  const resources: OwnedSandboxResources = {
    ...frame.resources,
    installId: ctx.installId,
    liveInstallId: ctx.liveInstallId,
    containers: pool,
  };

  const specCode = specRefusal(frame.spec);
  if (specCode) return done('refused', specCode);
  const prefix = dashPrefix({ HAIVE_INSTALL_ID: ctx.installId });
  const names = [frame.names.cli, ...frame.names.helpers];
  if (frame.leaseSealRead) names.push(frame.leaseSealRead.name);
  if (!names.every((n) => n.startsWith(prefix))) {
    return done('refused', 'resource_foreign');
  }
  try {
    resolvePrivateEnvNames(frame.leaseEnv, Object.keys(frame.leaseEnv));
  } catch {
    return done('refused', 'env_poison');
  }
  try {
    assertOwnedSandboxResources(resources, {
      image: frame.image,
      supervisionInstallId: ctx.installId,
      defaultWrapperWorkerRoot: wrapperWorkerRoot(),
    });
  } catch (error) {
    return error instanceof ResourceRefusal
      ? done('refused', error.code)
      : done('refused', 'resources_invalid');
  }

  if (frame.repo && frame.repo.target !== SANDBOX_WORKDIR) {
    return done('refused', 'mount_bind_arbitrary');
  }
  if (frame.resources.egress) {
    try {
      // The final environment: a lease variable overrides the spec's, so it is checked as well.
      assertEndpointAllowlisted(
        { ...(frame.spec.env as Record<string, string>), ...frame.leaseEnv },
        frame.resources.egress.domains,
      );
    } catch (error) {
      if (error instanceof EgressRefusal) return done('refused', error.code);
      throw error;
    }
  }

  const now = ctx.now ?? (() => performance.now());
  const { timeoutMs, maxRawBytes } = frame.limits;
  const deadline = { atMs: now() + timeoutMs, now };
  const hardStop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, hardStop.signal]);
  const commandEnv: Record<string, string> = {};
  for (const key of COMMAND_ENV_KEYS) {
    const value = ctx.env[key];
    if (value !== undefined) commandEnv[key] = value;
  }
  const supervision = { installId: ctx.installId, maxRawBytes, commandEnv };
  const helper = ownedHelperRunner(resources, { supervision, deadline, signal });
  const secrets = { ...frame.leaseEnv };

  let captured: { error: unknown } | undefined;
  const capture = (error: unknown): never => {
    captured ??= { error };
    throw error;
  };
  const repoMount = frame.repo
    ? { source: frame.repo.source, target: frame.repo.target, readOnly: false }
    : null;
  const authMounts = (frame.authMounts ?? []).map((m) => ({
    source: m.source,
    target: m.target,
    readOnly: false,
    kind: 'auth' as const,
  }));
  const inner = createSandboxSpawner(
    null,
    frame.image,
    repoMount,
    SANDBOX_WORKDIR,
    { mode: 'none', domains: [], ips: [] },
    [...(resources.egress?.domains ?? [])],
    [],
    authMounts,
    null,
    null,
    [],
    null,
    undefined,
    false,
    resources,
    frame.projectSettingsPolicy,
  );
  const spawner: PreparedInvocationRuntime['spawner'] = Object.assign(
    (...args: Parameters<typeof inner>) => inner(...args).catch(capture),
    { capturesRawBytes: true, publishesRawOutput: false },
  );
  const runtime: PreparedInvocationRuntime = {
    image: frame.image,
    workdir: SANDBOX_WORKDIR,
    mountRoot: SANDBOX_WORKDIR,
    secrets,
    mcpExtraArgs: [],
    validate: async (spec, image, extra) => {
      try {
        const checked = await recheckInvocationToolchain(
          spec,
          image,
          null,
          helper,
          undefined,
          extra,
        );
        return { spec: checked.spec, image: checked.image };
      } catch (error) {
        return capture(error);
      }
    },
    materializeEnvironment: async () => ({}),
    config: { promptCaching1h: async () => false },
    spawner,
    input: {},
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const hard = new Promise<'hard'>((resolve) => {
    timer = setTimeout(
      () => {
        hardStop.abort();
        resolve('hard');
      },
      timeoutMs + OWNED_CLEANUP_TIMEOUT_MS + HARD_STOP_SLACK_MS,
    );
  });
  type Settled = { outcome: ExecutionOutcome } | { error: unknown };
  const kernel: Promise<Settled> = executePreparedInvocation({
    spec: frame.spec as unknown as CliCommandSpec,
    runtime,
    limits: { timeoutMs, deadline },
    supervision,
    invocationId: null,
    signal,
    sinks: { chunk: async () => {} },
    fallbackPolicy: 'forbid',
  }).then(
    (outcome) => ({ outcome }),
    (error: unknown) => ({ error }),
  );
  let settled: Settled | 'hard';
  try {
    settled = await Promise.race([kernel, hard]);
  } finally {
    clearTimeout(timer);
  }

  if (settled === 'hard') return done('failed', 'deadline_exceeded', pool);
  if ('error' in settled) return mapFailure(settled.error, pool);
  if (captured) return mapFailure(captured.error, pool);
  const { outcome } = settled;
  const { evidence } = outcome;
  if (evidence === undefined) return done('failed', 'no_evidence', pool);
  const values = [...Object.values(frame.leaseEnv), ...frame.leaseSeal];
  if (frame.leaseSealRead) {
    const after = await readLeaseSeal(frame, frame.leaseSealRead, resources, pool, supervision);
    if (!after) return done('failed', 'seal_unavailable', pool);
    values.push(...after);
  }
  let files: { outcome: ResultFile; raw: ResultFile };
  try {
    files = await writeOutFiles(ctx.scopeDir, outcome, evidence, values);
  } catch (error) {
    return error instanceof SecretInOutputError
      ? done('failed', 'secret_in_output', pool)
      : done('failed', 'out_write_failed', pool);
  }
  return {
    kind: CHILD_RESULT_KIND,
    status: 'executed',
    outcome: {
      exitCode: outcome.exitCode,
      termination: evidence.termination.cause,
      rawComplete: evidence.raw.complete,
      files,
    },
    created: pool.createdList,
    cleaned: pool.cleanedList,
  };
}
