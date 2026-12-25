/** Frame protocol between the observation controller and its child. Dependency-free: the child entry imports it before any preflight. */

import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProjectSettingsPolicy } from '../queues/cli-exec/project-settings.js';

export const CHILD_READY_KIND = 'haive.benchmark.child.ready';
export const CHILD_REFUSED_KIND = 'haive.benchmark.child.refused';
export const CHILD_RUN_KIND = 'haive.benchmark.child.run';
export const CHILD_RESULT_KIND = 'haive.benchmark.child.result';

export const BENCHMARK_PROJECT_SETTINGS_POLICY: ProjectSettingsPolicy = 'benchmark-managed';

export const MAX_RUN_FRAME_BYTES = 1024 * 1024;
export const MAX_RUN_HELPER_NAMES = 16;
export const MAX_RUN_SEAL_VALUES = 64;
export const MAX_RUN_SEAL_VALUE_CHARS = 8192;
export const MIN_SEAL_CHARS = 16;
export const MAX_SEAL_TOTAL_CHARS = 64 * 1024;
/** The bounds the run frame codec holds a frame's limits to; the limits identity refuses what these refuse. */
export const MAX_RUN_TIMEOUT_MS = 86_400_000;
export const MAX_RUN_RAW_BYTES = 268_435_456;
export const MAX_RUN_CPUS = 1024;
export const MAX_RESULT_FRAME_BYTES = 64 * 1024;

export const CHILD_OUT_DIR = 'out';
export const CHILD_OUTCOME_FILE = 'outcome.json';
export const CHILD_RAW_FILE = 'raw.bin';
export const CHILD_REPOS_DIR = 'repos';

/** A local copy of the shared SECRET_LIKE_ENV_NAME: this module may import builtins only. A test pins them equal. */
export const CHILD_SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;

/** The exit code of a child that refused to start. */
export const CHILD_REFUSED_EXIT_CODE = 64;

/** The infrastructure keys the controller puts into a child env; the harness allowlist comes on top. */
export const CHILD_ENV_KEYS = [
  'PATH',
  'LANG',
  'HOME',
  'HAIVE_INSTALL_ID',
  'DATABASE_URL',
  'REDIS_URL',
  'DOCKER_CONFIG',
  'REPO_STORAGE_ROOT',
] as const;

/** The first stdin line the controller sends to a child. */
export interface ChildLaunchConfig {
  observation: string;
  liveInstallId: string;
  db: { database: string; role: string; nonce: string; startedAt: string };
  redis: { nonce: string; runId: string; forbiddenPorts: number[] };
}

export interface ChildRuntimeInventory {
  recipeVersion: string;
  recipeHash: string;
  executionMode: 'source' | 'dist';
  worker: string;
  libraries: string;
  module: string;
}

export interface ReadyFrame {
  kind: typeof CHILD_READY_KIND;
  installId: string;
  pid: number;
  node: { version: string; platform: string; arch: string };
  observation?: string;
  inventory?: ChildRuntimeInventory;
  /** Names only, never values. */
  envKeys?: string[];
  [extra: string]: unknown;
}

export interface RefusedFrame {
  kind: typeof CHILD_REFUSED_KIND;
  code: string;
  [extra: string]: unknown;
}

export type ChildFrame = { kind: string; [key: string]: unknown };

/** A frame is a line holding a JSON object of one of the child-to-controller kinds; every other line (pino included) is not one. */
export function parseFrameLine(line: string): ChildFrame | undefined {
  const text = line.trim();
  if (!text.startsWith('{')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const kind = (value as { kind?: unknown }).kind;
  return kind === CHILD_READY_KIND || kind === CHILD_REFUSED_KIND || kind === CHILD_RESULT_KIND
    ? (value as ChildFrame)
    : undefined;
}

export type FrameRefusalCode = 'frame_too_large' | 'frame_invalid' | 'env_poison';
export type FrameParse<T> = { ok: true; frame: T } | { ok: false; code: FrameRefusalCode };

export class FrameCodecError extends Error {
  readonly code: FrameRefusalCode;
  constructor(code: FrameRefusalCode) {
    super(code);
    this.name = 'FrameCodecError';
    this.code = code;
  }
}

/** What a login file must not show in a run's output: every long string leaf of a JSON document, else
 *  the whole text. Keys are never consulted. Null rather than seal nothing or only a part. */
export function sealValuesOf(
  content: string,
  limits: {
    minChars?: number;
    maxValues?: number;
    maxValueChars?: number;
    maxTotalChars?: number;
  } = {},
): string[] | null {
  const minChars = limits.minChars ?? MIN_SEAL_CHARS;
  const maxValues = limits.maxValues ?? MAX_RUN_SEAL_VALUES;
  const maxValueChars = limits.maxValueChars ?? MAX_RUN_SEAL_VALUE_CHARS;
  const maxTotalChars = limits.maxTotalChars ?? MAX_SEAL_TOTAL_CHARS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // The parse error quotes the content: it is dropped here.
  }
  const found = new Set<string>();
  const pending: unknown[] = [
    typeof parsed === 'string' || (typeof parsed === 'object' && parsed !== null)
      ? parsed
      : content.trim(),
  ];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (value.length >= minChars) found.add(value);
    } else if (typeof value === 'object' && value !== null) {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  const values = [...found];
  if (
    values.length === 0 ||
    values.length > maxValues ||
    values.some((v) => v.length > maxValueChars) ||
    values.reduce((n, v) => n + v.length, 0) > maxTotalChars
  )
    return null;
  return values;
}

export interface RunResources {
  labels: Record<string, string>;
  wrappers: { volume: string; workerPath: string; sandboxPath: string };
  npmCacheVolume: string;
  networks: { sandbox?: string };
  caps: { memoryMb: number; cpus: number; pidsLimit: number };
  tmpfsBytes: number;
  owned: { volumes: string[]; networks: string[]; bindRoots: string[] };
  /** The proven private egress scope the run may use instead of network none. */
  egress?: { network: string; domains: string[]; proxyEnv: Record<string, string> };
}

export interface RunFrame {
  kind: typeof CHILD_RUN_KIND;
  spec: Record<string, unknown>;
  image: string;
  names: { cli: string; helpers: string[] };
  leaseEnv: Record<string, string>;
  /** Values of the lease's login file, sealed out of the output; never an env. */
  leaseSeal: string[];
  /** The login file the executor reads again after the run, in the first auth mount, and the
   *  container name reserved for that read. Null for an env login. */
  leaseSealRead: { file: string; name: string } | null;
  limits: { timeoutMs: number; maxRawBytes: number };
  resources: RunResources;
  projectSettingsPolicy?: ProjectSettingsPolicy;
  /** The restored repository bind (host path); the executor fixes its target, mode and kind. */
  repo?: { source: string; target: string };
  /** The lease's auth volumes (names); the executor marks them kind auth, read-write. */
  authMounts?: { source: string; target: string }[];
}

export interface ResultFile {
  bytes: number;
  sha256: string;
}

export interface ResultOutcome {
  exitCode: number | null;
  termination: 'exit' | 'deadline' | 'cancel' | 'overflow' | null;
  rawComplete: boolean;
  files: { outcome: ResultFile; raw: ResultFile };
}

export interface ResultFrame {
  kind: typeof CHILD_RESULT_KIND;
  status: 'executed' | 'refused' | 'failed';
  code?: string;
  outcome?: ResultOutcome;
  created: Array<{ name: string; id: string }>;
  cleaned: Array<{
    status: 'verified-absent' | 'unknown' | 'failed';
    id?: string;
    name?: string;
    installId?: string;
    reason?: string;
  }>;
}

class Invalid extends Error {
  constructor(readonly refusal: FrameRefusalCode) {
    super(refusal);
  }
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const LEASE_KEY = /^[A-Z][A-Z0-9_]{0,63}$/;
const PROXY_KEY = /^[A-Za-z_]{1,32}$/;
const LABEL_KEY = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const VOLUME_NAME = NAME;
const RESULT_CODE = /^[a-z][a-z0-9_]{0,63}$/;

const invalid = (): never => {
  throw new Invalid('frame_invalid');
};

function record(
  value: unknown,
  keys: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
  const own = Object.keys(value);
  if (own.some((k) => !keys.includes(k) && !optional.includes(k))) return invalid();
  if (keys.some((k) => !own.includes(k))) return invalid();
  return value as Record<string, unknown>;
}

function str(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) return invalid();
  if (value.includes('\0')) return invalid();
  return value;
}

function int(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return invalid();
  }
  return value;
}

function match(value: unknown, re: RegExp): string {
  if (typeof value !== 'string' || !re.test(value)) return invalid();
  return value;
}

function list<T>(value: unknown, max: number, each: (v: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) return invalid();
  return value.map(each);
}

function entries(value: unknown, max: number): Array<[string, unknown]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
  const all = Object.entries(value);
  if (all.length > max) return invalid();
  return all;
}

/** Syntax only (a docker mount option is comma-split and colon-split); which paths and volumes are allowed is the executor's and the runtime guard's call. */
function mountPath(value: unknown, max: number): string {
  const p = str(value, 1, max);
  if (!p.startsWith('/') || p.split('/').includes('..') || /[,:]/.test(p)) return invalid();
  return p;
}

function checkMount(value: unknown, sourceMax: number, targetMax: number, volume: boolean) {
  const m = record(value, ['source', 'target']);
  return {
    source: volume ? match(m.source, VOLUME_NAME) : mountPath(m.source, sourceMax),
    target: mountPath(m.target, targetMax),
  };
}

function checkRun(
  value: unknown,
  maxHelpers: number,
  seal: { values: number; chars: number },
): RunFrame {
  const top = record(
    value,
    [
      'kind',
      'spec',
      'image',
      'names',
      'leaseEnv',
      'leaseSeal',
      'leaseSealRead',
      'limits',
      'resources',
    ],
    ['repo', 'authMounts', 'projectSettingsPolicy'],
  );
  if (top.kind !== CHILD_RUN_KIND) invalid();
  if (typeof top.spec !== 'object' || top.spec === null || Array.isArray(top.spec)) invalid();
  const spec = top.spec as Record<string, unknown>;
  const image = match(top.image, IMAGE);

  const names = record(top.names, ['cli', 'helpers']);
  const cli = match(names.cli, NAME);
  const helpers = list(names.helpers, maxHelpers, (v) => match(v, NAME));
  if (new Set([cli, ...helpers]).size !== helpers.length + 1) invalid();

  const leaseEnv: Record<string, string> = Object.create(null);
  let poisoned = false;
  for (const [key, v] of entries(top.leaseEnv, 16)) {
    if (!LEASE_KEY.test(key) || !CHILD_SECRET_ENV_NAME.test(key)) poisoned = true;
    else leaseEnv[key] = str(v, 1, 8192);
  }
  if (poisoned) throw new Invalid('env_poison');
  const leaseSeal = list(top.leaseSeal, seal.values, (v) => str(v, 1, seal.chars));

  const lim = record(top.limits, ['timeoutMs', 'maxRawBytes']);
  const limits = {
    timeoutMs: int(lim.timeoutMs, 1, MAX_RUN_TIMEOUT_MS),
    maxRawBytes: int(lim.maxRawBytes, 0, MAX_RUN_RAW_BYTES),
  };

  const r = record(
    top.resources,
    ['labels', 'wrappers', 'npmCacheVolume', 'networks', 'caps', 'tmpfsBytes', 'owned'],
    ['egress'],
  );
  const labels: Record<string, string> = {};
  for (const [key, v] of entries(r.labels, 16)) {
    labels[match(key, LABEL_KEY)] = str(v, 0, 256);
  }
  const w = record(r.wrappers, ['volume', 'workerPath', 'sandboxPath']);
  const wrappers = {
    volume: str(w.volume, 1, 512),
    workerPath: str(w.workerPath, 1, 512),
    sandboxPath: str(w.sandboxPath, 1, 512),
  };
  const npmCacheVolume = str(r.npmCacheVolume, 1, 512);
  const n = record(r.networks, [], ['sandbox']);
  const networks: { sandbox?: string } =
    n.sandbox === undefined ? {} : { sandbox: str(n.sandbox, 1, 512) };
  const c = record(r.caps, ['memoryMb', 'cpus', 'pidsLimit']);
  if (
    typeof c.cpus !== 'number' ||
    !Number.isFinite(c.cpus) ||
    c.cpus <= 0 ||
    c.cpus > MAX_RUN_CPUS
  )
    invalid();
  const caps = {
    memoryMb: int(c.memoryMb, 1, Number.MAX_SAFE_INTEGER),
    cpus: c.cpus as number,
    pidsLimit: int(c.pidsLimit, 1, Number.MAX_SAFE_INTEGER),
  };
  const tmpfsBytes = int(r.tmpfsBytes, 1, Number.MAX_SAFE_INTEGER);
  const o = record(r.owned, ['volumes', 'networks', 'bindRoots']);
  const owned = {
    volumes: list(o.volumes, 64, (v) => str(v, 1, 512)),
    networks: list(o.networks, 64, (v) => str(v, 1, 512)),
    bindRoots: list(o.bindRoots, 64, (v) => str(v, 1, 512)),
  };

  let egress: RunResources['egress'];
  if (r.egress !== undefined) {
    const e = record(r.egress, ['network', 'domains', 'proxyEnv']);
    const proxyEnv: Record<string, string> = Object.create(null);
    for (const [key, v] of entries(e.proxyEnv, 6)) {
      proxyEnv[match(key, PROXY_KEY)] = str(v, 1, 1024);
    }
    egress = {
      network: str(e.network, 1, 512),
      domains: list(e.domains, 64, (v) => str(v, 1, 253)),
      proxyEnv,
    };
  }

  if (
    top.projectSettingsPolicy !== undefined &&
    top.projectSettingsPolicy !== BENCHMARK_PROJECT_SETTINGS_POLICY
  )
    invalid();
  const projectSettingsPolicy = top.projectSettingsPolicy as RunFrame['projectSettingsPolicy'];
  const repo = top.repo === undefined ? undefined : checkMount(top.repo, 512, 256, false);
  const authMounts =
    top.authMounts === undefined
      ? undefined
      : list(top.authMounts, 4, (v) => checkMount(v, 512, 256, true));
  let leaseSealRead: RunFrame['leaseSealRead'] = null;
  if (top.leaseSealRead !== null) {
    const s = record(top.leaseSealRead, ['file', 'name']);
    // An empty segment also covers a leading slash.
    const file = str(s.file, 1, 255);
    if (file.split('/').some((part) => ['', '.', '..'].includes(part))) invalid();
    const name = match(s.name, NAME);
    if (name === cli || helpers.includes(name) || !authMounts?.length) invalid();
    leaseSealRead = { file, name };
  }

  return {
    kind: CHILD_RUN_KIND,
    spec: spec,
    image,
    names: { cli, helpers },
    leaseEnv,
    leaseSeal,
    leaseSealRead,
    limits,
    resources: {
      labels,
      wrappers,
      npmCacheVolume,
      networks,
      caps,
      tmpfsBytes,
      owned,
      ...(egress ? { egress } : {}),
    },
    ...(projectSettingsPolicy ? { projectSettingsPolicy } : {}),
    ...(repo ? { repo } : {}),
    ...(authMounts ? { authMounts } : {}),
  };
}

function checkFile(value: unknown): ResultFile {
  const f = record(value, ['bytes', 'sha256']);
  return { bytes: int(f.bytes, 0, Number.MAX_SAFE_INTEGER), sha256: match(f.sha256, HEX64) };
}

const TERMINATIONS = ['exit', 'deadline', 'cancel', 'overflow'] as const;
const CLEAN_STATUSES = ['verified-absent', 'unknown', 'failed'] as const;

function checkResult(value: unknown): ResultFrame {
  const top = record(value, ['kind', 'status', 'created', 'cleaned'], ['code', 'outcome']);
  if (top.kind !== CHILD_RESULT_KIND) invalid();
  const status = top.status;
  if (status !== 'executed' && status !== 'refused' && status !== 'failed') return invalid();
  const executed = status === 'executed';
  if (executed === (top.code !== undefined)) invalid();
  if (executed !== (top.outcome !== undefined)) invalid();

  const created = list(top.created, 64, (v) => {
    const e = record(v, ['name', 'id']);
    return { name: match(e.name, NAME), id: match(e.id, HEX64) };
  });
  const cleaned = list(top.cleaned, 64, (v) => {
    // status is required: the CLEAN_STATUSES check below refuses it when absent.
    const e = record(v, [], ['id', 'name', 'installId', 'reason', 'status']);
    const st = e.status;
    if (!CLEAN_STATUSES.includes(st as never)) invalid();
    const out: ResultFrame['cleaned'][number] = { status: st as (typeof CLEAN_STATUSES)[number] };
    if (e.id !== undefined) out.id = match(e.id, HEX64);
    if (e.name !== undefined) out.name = match(e.name, NAME);
    if (e.installId !== undefined) out.installId = str(e.installId, 0, 128);
    if (e.reason !== undefined) out.reason = str(e.reason, 0, 256);
    return out;
  });

  const frame: ResultFrame = { kind: CHILD_RESULT_KIND, status, created, cleaned };
  if (!executed) frame.code = match(top.code, RESULT_CODE);
  else {
    const o = record(top.outcome, ['exitCode', 'termination', 'rawComplete', 'files']);
    const exitCode =
      o.exitCode === null
        ? null
        : int(o.exitCode, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const termination = o.termination === null ? null : o.termination;
    if (termination !== null && !TERMINATIONS.includes(termination as never)) invalid();
    if (typeof o.rawComplete !== 'boolean') invalid();
    const files = record(o.files, ['outcome', 'raw']);
    frame.outcome = {
      exitCode,
      termination: termination as ResultOutcome['termination'],
      rawComplete: o.rawComplete as boolean,
      files: { outcome: checkFile(files.outcome), raw: checkFile(files.raw) },
    };
  }
  return frame;
}

function guard<T>(fn: () => T): FrameParse<T> {
  try {
    return { ok: true, frame: fn() };
  } catch (e) {
    return { ok: false, code: e instanceof Invalid ? e.refusal : 'frame_invalid' };
  }
}

export function parseRunFrameLine(
  line: string,
  maxBytes = MAX_RUN_FRAME_BYTES,
  maxHelpers = MAX_RUN_HELPER_NAMES,
  seal = { values: MAX_RUN_SEAL_VALUES, chars: MAX_RUN_SEAL_VALUE_CHARS },
): FrameParse<RunFrame> {
  if (Buffer.byteLength(line) > maxBytes) return { ok: false, code: 'frame_too_large' };
  return guard(() => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return invalid();
    }
    return checkRun(value, maxHelpers, seal);
  });
}

export function encodeRunFrame(frame: RunFrame, maxBytes = MAX_RUN_FRAME_BYTES): string {
  const text = JSON.stringify(frame);
  const parsed = parseRunFrameLine(text, maxBytes);
  if (!parsed.ok) throw new FrameCodecError(parsed.code);
  return text;
}

export function parseResultFrame(
  value: unknown,
  maxBytes = MAX_RESULT_FRAME_BYTES,
): FrameParse<ResultFrame> {
  return guard(() => {
    const frame = checkResult(value);
    if (Buffer.byteLength(JSON.stringify(frame)) > maxBytes) throw new Invalid('frame_too_large');
    return frame;
  });
}

export function encodeResultFrame(frame: ResultFrame): string {
  const parsed = parseResultFrame(frame);
  if (!parsed.ok) throw new FrameCodecError(parsed.code);
  return JSON.stringify(parsed.frame);
}

export function scopeLayout(home: string): { dir: string; repos: string; out: string } {
  if (!isAbsolute(home) || resolve(home) === '/') {
    throw new RangeError('the scope home must be an absolute non-root path');
  }
  const dir = dirname(resolve(home));
  return { dir, repos: join(dir, CHILD_REPOS_DIR), out: join(dir, CHILD_OUT_DIR) };
}

export function isScopeRepoRoot(home: string, root: string): boolean {
  try {
    return root === scopeLayout(home).repos;
  } catch {
    return false;
  }
}
