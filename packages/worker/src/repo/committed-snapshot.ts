import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import type { SnapshotFile } from '@haive/shared/step';
import {
  parseCommittedSnapshotRefs,
  type CommittedSnapshotOmission,
  type CommittedSnapshotRef,
  type CommittedSnapshotRefusal,
  taskScratchSubpath,
} from '@haive/shared';
import { logger as log, serializeError } from '@haive/shared/logger';
import {
  ensureDirNoFollow,
  lstatNoFollow,
  openDirNoFollow,
  readFileNoFollow,
  readdirNoFollow,
  removeNoFollow,
  renameNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import { spawn } from 'node:child_process';
import { gitGaveNoAnswer, hardenGitArgs } from './git-exec.js';
import { quoteAlternatePath } from './scan-git-workspace.js';
import { STORED_OBJECTS_GIT_ENV } from './stored-objects.js';
import { runGitTool } from './git-tool.js';
import type { RunToolOptions } from './tool-spawn.js';
import { withTaskScratchWorkspace } from './scratch-workspace.js';

export const SNAPSHOT_BASE_TARGET = '/haive/diff-base';
export const SNAPSHOT_LIMITS = {
  maxBytes: 256 * 1024 * 1024,
  maxInventoryBytes: 16 * 1024 * 1024,
  maxEntries: 50_000,
  maxDepth: 64,
  maxReadBytes: 16 * 1024 * 1024,
  timeoutMs: 300_000,
};
export class CommittedSnapshotError extends Error {
  declare readonly refusal?: CommittedSnapshotRefusal;
  constructor(cause?: unknown, message?: string, refusal?: CommittedSnapshotRefusal) {
    super(
      message ??
        'SNAPSHOT_INVALID: Committed snapshot is unavailable or invalid. Restore its recorded objects and inventory, or use Retry to start a new analysis generation.',
      { cause },
    );
    this.name = 'CommittedSnapshotError';
    // Not enumerable: a log serializer would copy a path as long as the repository makes it.
    Object.defineProperty(this, 'refusal', { value: refusal });
  }
}
/** Repository names reach messages: quoted, escaped onto one line and capped. */
export function shownPath(value: string): string {
  const quoted = JSON.stringify(value).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    (found) =>
      found
        .split('')
        .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
        .join(''),
  );
  if (quoted.length <= 300) return quoted;
  return `${quoted.slice(0, 296).replace(/[\uD800-\uDBFF]$/, '')}..."`;
}
const shownBytes = (n: number) =>
  n >= 1024 * 1024 && n % (1024 * 1024) === 0 ? `${n / (1024 * 1024)} MiB` : `${n} bytes`;
const shownTime = (ms: number) => (ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);

function refused(
  code: CommittedSnapshotRefusal['code'],
  at?: string,
  limit?: number,
): CommittedSnapshotError {
  const refusal: CommittedSnapshotRefusal = {
    code,
    ...(at ? { path: at } : {}),
    ...(limit === undefined ? {} : { limit }),
  };
  const named = at ? shownPath(at) : null;
  const max = limit ?? 0;
  const detail: Record<CommittedSnapshotRefusal['code'], () => string> = {
    byte_limit: () => `file ${named} takes the snapshot past the size limit of ${shownBytes(max)}`,
    entry_limit: () => `the snapshot exceeds the limit of ${max} tree entries`,
    depth_limit: () => `directory ${named} is past the depth limit of ${max} levels`,
    time_limit: () => `the work passed the time limit of ${shownTime(max)}`,
    object_limit: () =>
      `the git object for ${named ?? 'the commit or root tree'} is over the limit of ${shownBytes(max)}`,
    inventory_limit: () => `the file inventory is over the limit of ${shownBytes(max)}`,
    unsupported_entry: () => `${named} has an unsupported git file mode`,
    invalid_name: () => `${named ?? 'an entry with an empty name'} is not an allowed file name`,
    invalid_object: () =>
      `the git object for ${named ?? 'the commit or root tree'} is missing, malformed or corrupt`,
    tree_changed: () =>
      `${named ?? 'the root'} in the materialized snapshot tree is missing, extra or altered`,
  };
  return new CommittedSnapshotError(
    undefined,
    `SNAPSHOT_INVALID: Committed snapshot refused: ${detail[code]()}.`,
    refusal,
  );
}
export { isCommittedSnapshotFailure } from '../queues/cli-exec/failure-class.js';
export class SnapshotReservationPredatesError extends CommittedSnapshotError {
  constructor() {
    super(
      undefined,
      'SNAPSHOT_INVALID: This reservation predates committed snapshots. Use Retry to start a new analysis generation.',
    );
    this.name = 'SnapshotReservationPredatesError';
  }
}

function transientDatabaseFault(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (
    let e = error;
    e && typeof e === 'object' && !seen.has(e);
    e = (e as { cause?: unknown }).cause
  ) {
    seen.add(e);
    const code = (e as { code?: unknown }).code;
    if (
      typeof code === 'string' &&
      (code.startsWith('CONNECTION_') ||
        code.startsWith('08') ||
        [
          'CONNECT_TIMEOUT',
          'ECONNRESET',
          'ECONNREFUSED',
          'ETIMEDOUT',
          'EPIPE',
          '53300',
          '57P01',
          '57P02',
          '57P03',
        ].includes(code))
    )
      return true;
  }
  return false;
}
function snapshotFailure(error: unknown, taskId: string, refs: object): Error {
  if (error instanceof CommittedSnapshotError && error.cause !== undefined) return error;
  const ids: Record<string, string> = {};
  for (const key of ['snapshotRef', 'baseSnapshotRef'] as const) {
    const ref = (refs as Record<string, unknown>)[key];
    if (ref && typeof ref === 'object') {
      for (const field of ['inventoryId', 'commitOid', 'treeOid'] as const) {
        const value = (ref as Record<string, unknown>)[field];
        if (
          typeof value === 'string' &&
          /^(?:[0-9a-f-]{36}|[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
        )
          ids[`${key}_${field}`] = value;
      }
    }
  }
  const commitOid = (refs as { commitOid?: unknown }).commitOid;
  if (typeof commitOid === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitOid))
    ids.commitOid = commitOid;
  const refusal = error instanceof CommittedSnapshotError ? error.refusal : undefined;
  log.warn(
    {
      err: serializeError(error),
      taskId,
      ...ids,
      ...(refusal
        ? { refusal: { ...refusal, ...(refusal.path ? { path: shownPath(refusal.path) } : {}) } }
        : {}),
    },
    'Committed snapshot resolution failed',
  );
  return new CommittedSnapshotError(error, refusal ? (error as Error).message : undefined, refusal);
}
type Scope = Pick<CommittedSnapshotRef, 'userId' | 'repositoryId' | 'taskId'>;
export interface SnapshotOptions {
  scope: Scope;
  repositoryRoot: string;
  storageRoot?: string;
  limits?: Partial<typeof SNAPSHOT_LIMITS>;
  /** Worker-only: require the task's retained scan store for issuance. */
  scanObjects?: boolean;
}
type Entry = { path: string; oid: string; mode: '100644' | '100755'; size: number };
export interface ResolvedCommittedSnapshot {
  workerRoot: string;
  subpath: string;
  tracked: ReadonlySet<string>;
  /** Symlinks and submodules of the commit, none of which the tree holds. */
  omissions: readonly CommittedSnapshotOmission[];
}
export interface ResolvedCommittedSnapshots {
  target: ResolvedCommittedSnapshot;
  base: ResolvedCommittedSnapshot | null;
}
/** Scoped to ONE fan-out; never pass this cache to execution, which rechecks mounted bytes. */
export type SnapshotDispatchCache = Map<
  string,
  { identity: string; snapshot: ResolvedCommittedSnapshot }
>;
export function snapshotToolProfile<T extends 'full' | 'rag_only' | 'none' | undefined>(
  snapshot: boolean,
  requested: T,
): T | 'rag_only' {
  return snapshot && requested !== 'none' ? 'rag_only' : requested;
}
const storageRoot = () => process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const objectHash = (kind: string, data: Buffer, width: number) =>
  createHash(width === 40 ? 'sha1' : 'sha256')
    .update(`${kind} ${data.length}\0`)
    .update(data)
    .digest('hex');
const validPath = (name: string) =>
  name.length > 0 &&
  !name.includes('\\') &&
  !name.includes('\0') &&
  name.split('/').every((p) => p !== '' && p !== '.' && p !== '..' && p.toLowerCase() !== '.git');

function budget(opts: SnapshotOptions, signal?: AbortSignal) {
  const limits = { ...SNAPSHOT_LIMITS, ...opts.limits };
  const maxInventoryBytes = Math.min(limits.maxInventoryBytes, limits.maxEntries * 512);
  const deadline = Date.now() + limits.timeoutMs;
  const check = () => {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw refused('time_limit', undefined, limits.timeoutMs);
  };
  check();
  const timeout = AbortSignal.timeout(limits.timeoutMs);
  return {
    limits,
    maxInventoryBytes,
    check,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  };
}

/** No checkout, archive filters, hooks, transport or ambient credentials. Git receives only a held
 * .git descriptor. Every object is independently hashed, including trees and the commit itself. */
async function withObjects<T>(
  opts: SnapshotOptions,
  use: (
    git: (kind: string, oid: string, cap: number, at?: string) => Promise<Buffer>,
  ) => Promise<T>,
  b: ReturnType<typeof budget>,
): Promise<T> {
  if (opts.scanObjects) {
    const scanRel = `${taskScratchSubpath(opts.scope.userId, opts.scope.taskId)}/scan.git`;
    return withScanObjects(opts, scanRel, use, b);
  }
  const dir = await openDirNoFollow(opts.repositoryRoot, '.git');
  // An abort rejects the tool while its dialogue may still be reading through `dir`.
  let dialogue: Promise<void> | undefined;
  const tracked =
    (run: NonNullable<RunToolOptions['interact']>): NonNullable<RunToolOptions['interact']> =>
    (input, output) =>
      (dialogue = run(input, output));
  try {
    const anchor = `/proc/self/fd/${dir.fd}`;
    for (const rel of ['objects', 'objects/pack']) {
      const info = await lstatNoFollow(anchor, rel, { strict: true });
      if (info && info.kind !== 'directory') throw new CommittedSnapshotError();
    }
    for (const rel of ['objects/info/alternates', 'objects/info/http-alternates']) {
      if (await lstatNoFollow(anchor, rel, { strict: true })) throw new CommittedSnapshotError();
    }
    let value!: T;
    const child = runGitTool(dir, ['cat-file', '--batch-command'], {
      signal: b.signal,
      interact: tracked(async (input, output) => {
        const chunks = output[Symbol.asyncIterator]();
        let pending = Buffer.alloc(0);
        async function read(size: number): Promise<Buffer> {
          const parts: Buffer[] = [];
          let remaining = size;
          while (remaining > 0) {
            if (pending.length === 0) {
              const next = await chunks.next();
              if (next.done) throw new Error('Git object stream ended early');
              pending = Buffer.from(next.value);
            }
            const take = Math.min(remaining, pending.length);
            parts.push(pending.subarray(0, take));
            pending = pending.subarray(take);
            remaining -= take;
          }
          return Buffer.concat(parts, size);
        }
        value = await use(async (kind, oid, cap, at) => {
          b.check();
          if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new CommittedSnapshotError();
          input.write(`${kind === '-s' ? 'info' : 'contents'} ${oid}\n`);
          let header = '';
          for (let i = 0; i < 256; i++) {
            const byte = (await read(1))[0]!;
            if (byte === 10) break;
            header += String.fromCharCode(byte);
          }
          const match = /^([0-9a-f]+) (commit|tree|blob) ([0-9]+)$/.exec(header);
          const size = Number(match?.[3]);
          if (!match || match[1] !== oid || !Number.isSafeInteger(size) || size < 0)
            throw refused('invalid_object', at);
          if (kind === '-s') {
            if (match[2] !== 'blob') throw refused('invalid_object', at);
            return Buffer.from(String(size));
          }
          if (match[2] !== kind) throw refused('invalid_object', at);
          if (size > cap) {
            // A blob's cap is its recorded size, so only a commit or tree meets a limit.
            if (kind === 'blob') throw refused('invalid_object', at);
            throw refused('object_limit', at, cap);
          }
          const data = await read(size);
          if ((await read(1))[0] !== 10 || objectHash(kind, data, oid.length) !== oid)
            throw refused('invalid_object', at);
          b.check();
          return data;
        });
      }),
    });
    try {
      await child;
    } catch (error) {
      const specific =
        error instanceof SnapshotConsumerError ||
        (error instanceof CommittedSnapshotError && error.refusal);
      // The deadline kills the child, which then fails as an abort or a broken stream.
      if (!specific && b.signal.aborted) throw refused('time_limit', undefined, b.limits.timeoutMs);
      throw error;
    }
    return value;
  } finally {
    await dialogue?.catch(() => undefined);
    await dir.close();
  }
}

/** Called only while owned() holds the task section, never inside a scan callback.
 * The alternate and minimal config must still be exactly those R2 wrote. Host Git
 * reads by path as the worker user; no checkout config or ambient routing is loaded. */
async function withScanObjects<T>(
  opts: SnapshotOptions,
  scanRel: string,
  use: (
    git: (kind: string, oid: string, cap: number, at?: string) => Promise<Buffer>,
  ) => Promise<T>,
  b: ReturnType<typeof budget>,
): Promise<T> {
  const storage = opts.storageRoot ?? storageRoot();
  for (const rel of [scanRel, path.posix.dirname(scanRel)]) {
    const info = await lstatNoFollow(storage, rel, { strict: true });
    if (
      info?.kind !== 'directory' ||
      info.stats.uid !== process.getuid?.() ||
      (info.stats.mode & 0o022) !== 0 ||
      (rel === scanRel && (info.stats.mode & 0o7777) !== 0o700)
    )
      throw new CommittedSnapshotError();
  }
  const dir = await openDirNoFollow(storage, scanRel);
  try {
    const anchor = `/proc/self/fd/${dir.fd}`;
    for (const [root, rels] of [
      [opts.repositoryRoot, ['.git', '.git/objects', '.git/objects/pack', '.git/objects/info']],
      [anchor, ['objects', 'objects/pack', 'objects/info']],
    ] as const) {
      for (const rel of rels) {
        const info = await lstatNoFollow(root, rel, { strict: true });
        if (
          (!info && (rel === '.git' || rel === '.git/objects' || rel === 'objects')) ||
          (info && info.kind !== 'directory')
        )
          throw new CommittedSnapshotError();
      }
      for (const rel of [
        'objects/info/http-alternates',
        ...(root === anchor ? [] : ['objects/info/alternates']),
      ])
        if (await lstatNoFollow(root, root === anchor ? rel : `.git/${rel}`, { strict: true }))
          throw new CommittedSnapshotError();
    }
    const read = async (rel: string) =>
      (await readFileNoFollow(anchor, rel, { strict: true, maxBytes: 4096 }))?.data.toString();
    if (
      (await read('objects/info/alternates')) !==
      `${quoteAlternatePath(path.resolve(opts.repositoryRoot, '.git/objects'))}\n`
    )
      throw new CommittedSnapshotError();
    const config = await read('config');
    if (
      config !== '[core]\n\trepositoryformatversion = 0\n\tbare = true\n' &&
      config !==
        '[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectFormat = sha256\n'
    )
      throw new CommittedSnapshotError();
    const env = Object.fromEntries(
      Object.keys(process.env)
        .filter((k) => k.startsWith('GIT_'))
        .map((k) => [k, undefined]),
    );
    const child = spawn(
      'git',
      hardenGitArgs([
        '--git-dir=.',
        '--bare',
        '-c',
        'safe.directory=*',
        '-c',
        'core.commitGraph=false',
        '-c',
        'core.multiPackIndex=false',
        'cat-file',
        '--batch-command',
      ]),
      {
        cwd: anchor,
        env: {
          PATH: process.env.PATH,
          LANG: 'C',
          ...env,
          ...STORED_OBJECTS_GIT_ENV,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_NO_LAZY_FETCH: '1',
        },
        stdio: ['pipe', 'pipe', 'ignore'],
        signal: b.signal,
        killSignal: 'SIGKILL',
      },
    );
    // Always reap the child before releasing the held store, including protocol failures.
    const exited = new Promise<number>((resolve) => {
      child.once('error', () => resolve(-1));
      child.once('close', (code) => resolve(code ?? -1));
    });
    child.stdin.on('error', () => undefined);
    let value!: T;
    let failure: unknown;
    let stoppedForFailure = false;
    try {
      const input = child.stdin,
        output = child.stdout;
      const chunks = output[Symbol.asyncIterator]();
      let pending = Buffer.alloc(0);
      async function read(size: number): Promise<Buffer> {
        const data = Buffer.allocUnsafe(size);
        let remaining = size;
        while (remaining > 0) {
          if (pending.length === 0) {
            const next = await chunks.next();
            if (next.done) throw new Error('Git object stream ended early');
            pending = Buffer.from(next.value);
          }
          const take = Math.min(remaining, pending.length);
          pending.copy(data, size - remaining, 0, take);
          pending = pending.subarray(take);
          remaining -= take;
        }
        return data;
      }
      value = await use(async (kind, oid, cap, at) => {
        b.check();
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw new CommittedSnapshotError();
        input.write(`${kind === '-s' ? 'info' : 'contents'} ${oid}\n`);
        let header = '';
        for (let i = 0; i < 256; i++) {
          const byte = (await read(1))[0]!;
          if (byte === 10) break;
          header += String.fromCharCode(byte);
        }
        const match = /^([0-9a-f]+) (commit|tree|blob) ([0-9]+)$/.exec(header);
        const size = Number(match?.[3]);
        if (!match || match[1] !== oid || !Number.isSafeInteger(size) || size < 0)
          throw refused('invalid_object', at);
        if (kind === '-s') {
          if (match[2] !== 'blob') throw refused('invalid_object', at);
          return Buffer.from(String(size));
        }
        if (match[2] !== kind) throw refused('invalid_object', at);
        if (size > cap) {
          // A blob's cap is its recorded size, so only a commit or tree meets a limit.
          if (kind === 'blob') throw refused('invalid_object', at);
          throw refused('object_limit', at, cap);
        }
        const data = await read(size);
        if ((await read(1))[0] !== 10 || objectHash(kind, data, oid.length) !== oid)
          throw refused('invalid_object', at);
        b.check();
        return data;
      });
    } catch (error) {
      failure = error;
    } finally {
      child.stdin.end();
      if (failure) {
        stoppedForFailure =
          child.exitCode === null && child.signalCode === null && child.kill('SIGKILL');
        child.stdout.destroy();
      }
    }
    const code = await exited;
    if (b.signal.aborted) throw refused('time_limit', undefined, b.limits.timeoutMs);
    if (gitGaveNoAnswer({ code }) && !stoppedForFailure) throw new CommittedSnapshotError();
    // A precise protocol refusal survives only the kill we used to stop its child.
    if (failure instanceof CommittedSnapshotError || failure instanceof SnapshotConsumerError)
      throw failure;
    if (failure) throw failure;
    if (gitGaveNoAnswer({ code })) throw new CommittedSnapshotError();
    if (code !== 0) throw new CommittedSnapshotError();
    return value;
  } finally {
    await dir.close();
  }
}

async function inventory(
  commitOid: string,
  opts: SnapshotOptions,
  git: (kind: string, oid: string, cap: number, at?: string) => Promise<Buffer>,
  b: ReturnType<typeof budget>,
) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitOid)) throw new CommittedSnapshotError();
  const commit = await git('commit', commitOid, 1024 * 1024);
  const treeOid = /^tree ([0-9a-f]+)\n/.exec(commit.toString('utf8'))?.[1];
  if (!treeOid || treeOid.length !== commitOid.length) throw refused('invalid_object');
  const entries: Entry[] = [];
  const omissions: CommittedSnapshotOmission[] = [];
  let count = 0,
    bytes = 0;
  async function tree(oid: string, prefix: string, depth: number): Promise<void> {
    b.check();
    const directory = prefix.slice(0, -1);
    if (depth > b.limits.maxDepth) throw refused('depth_limit', directory, b.limits.maxDepth);
    const cap = Math.min(16 * 1024 * 1024, b.limits.maxEntries * 512);
    const raw = await git('tree', oid, cap, directory);
    const names = new Set<string>();
    let pos = 0;
    while (pos < raw.length) {
      if (++count > b.limits.maxEntries)
        throw refused('entry_limit', undefined, b.limits.maxEntries);
      const space = raw.indexOf(32, pos),
        nul = raw.indexOf(0, space + 1);
      if (space < pos || nul < space || nul + 1 + oid.length / 2 > raw.length)
        throw refused('invalid_object', directory);
      // `ascii` drops the high bit, which would read a malformed mode as a real one.
      const mode = raw.subarray(pos, space).toString('latin1');
      const nameBytes = raw.subarray(space + 1, nul),
        name = nameBytes.toString('utf8');
      const rel = prefix + name;
      if (!Buffer.from(name).equals(nameBytes) || name.includes('/') || !validPath(name))
        throw refused('invalid_name', rel);
      // One name per tree, or a file or directory could stand where a link was omitted.
      if (names.has(name)) throw refused('invalid_object', rel);
      names.add(name);
      const child = raw.subarray(nul + 1, nul + 1 + oid.length / 2).toString('hex');
      pos = nul + 1 + oid.length / 2;
      // No file system here holds a longer name. An omitted link is never written, so it may.
      if (nameBytes.length > 255 && ['40000', '100644', '100755'].includes(mode))
        throw refused('invalid_name', rel);
      if (mode === '40000') {
        await tree(child, rel + '/', depth + 1);
        continue;
      }
      // Symlinks and gitlinks have no immutable regular-file view. Omit rather than dereference.
      if (mode === '120000' || mode === '160000') {
        omissions.push({ path: rel, kind: mode === '120000' ? 'symlink' : 'submodule' });
        continue;
      }
      if (mode !== '100644' && mode !== '100755') throw refused('unsupported_entry', rel);
      const size = Number((await git('-s', child, 64, rel)).toString('ascii').trim());
      bytes += size;
      if (!Number.isSafeInteger(size) || size < 0) throw refused('invalid_object', rel);
      if (bytes > b.limits.maxBytes) throw refused('byte_limit', rel, b.limits.maxBytes);
      entries.push({ path: rel, oid: child, mode, size });
    }
  }
  await tree(treeOid, '', 0);
  const byPath = (a: { path: string }, c: { path: string }) =>
    a.path < c.path ? -1 : a.path > c.path ? 1 : 0;
  entries.sort(byPath);
  omissions.sort(byPath);
  const body = JSON.stringify({
    version: 1,
    userId: opts.scope.userId,
    repositoryId: opts.scope.repositoryId,
    taskId: opts.scope.taskId,
    commitOid,
    treeOid,
    entries,
    // Absent when empty, so a stored inventory without links still matches byte for byte.
    ...(omissions.length ? { omissions } : {}),
  });
  if (Buffer.byteLength(body) > b.maxInventoryBytes)
    throw refused('inventory_limit', undefined, b.maxInventoryBytes);
  return { treeOid, entries, omissions, body };
}

export const REPLAY_LIMITS = { maxEntries: 50_000, maxBytes: 512 * 1024 * 1024 };

/** No snapshot publication, checkout or host staging. Refuse omissions before
 * handing the private runner even the first verified blob. */
export async function exportReplayTree(
  commitOid: string,
  options: SnapshotOptions & { signal?: AbortSignal },
  write: (entry: Readonly<Entry>, data: Buffer) => Promise<void>,
): Promise<void> {
  const opts = { ...options, limits: { ...REPLAY_LIMITS, ...options.limits } };
  const b = budget(opts, options.signal);
  await withObjects(
    opts,
    async (git) => {
      const { entries, omissions } = await inventory(commitOid, opts, git, b);
      if (omissions.length)
        throw new CommittedSnapshotError(undefined, 'Base contains a symlink or submodule');
      for (const entry of entries) {
        const data = await git('blob', entry.oid, entry.size, entry.path);
        if (data.length !== entry.size) throw refused('invalid_object', entry.path);
        await write(entry, data);
      }
      b.check();
    },
    b,
  );
}

/** All artifact IO is relative to the held storage owner, never a sandbox-chosen anchor. The
 * private namespace is host-owned; trees alone are mounted. The scratch reaper shares this fence. */
async function owned<T>(
  opts: SnapshotOptions,
  use: (anchor: string, namespace: string) => Promise<T>,
): Promise<T> {
  // Reuse the strict owner DTO even for issuance, before deriving any path.
  parseCommittedSnapshotRefs({
    snapshotRef: {
      version: 1,
      ...opts.scope,
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      inventoryId: randomUUID(),
      inventorySha256: '0'.repeat(64),
    },
  });
  return withTaskScratchWorkspace(opts.scope.userId, opts.scope.taskId, async () => {
    const root = opts.storageRoot ?? storageRoot();
    await ensureDirNoFollow(root, opts.scope.userId);
    const owner = await openDirNoFollow(root, opts.scope.userId);
    try {
      const anchor = `/proc/self/fd/${owner.fd}`;
      const namespace = `_scratch/${opts.scope.taskId}/committed-snapshots`;
      await ensureDirNoFollow(anchor, namespace, { mode: 0o700 });
      const info = await lstatNoFollow(anchor, namespace, { strict: true });
      if (
        info?.kind !== 'directory' ||
        info.stats.uid !== process.getuid?.() ||
        (info.stats.mode & 0o777) !== 0o700
      )
        throw new CommittedSnapshotError();
      return await use(anchor, namespace);
    } finally {
      await owner.close();
    }
  });
}

async function materialize(
  anchor: string,
  artifact: string,
  entries: Entry[],
  git: (kind: string, oid: string, cap: number, at?: string) => Promise<Buffer>,
  b: ReturnType<typeof budget>,
) {
  const tree = `${artifact}/tree`;
  const tracked = new Map(entries.map((e) => [e.path, e]));
  let bytes = 0,
    count = 0;
  const seen = new Set<string>();
  const directories = new Set(
    entries.flatMap((e) => {
      const parts = e.path.split('/');
      return parts.slice(0, -1).map((_part, i) => parts.slice(0, i + 1).join('/') + '/');
    }),
  );
  async function verify(dir: string, depth: number) {
    b.check();
    const at = dir.slice(tree.length + 1);
    if (depth > b.limits.maxDepth) throw refused('depth_limit', at, b.limits.maxDepth);
    const directory = await lstatNoFollow(anchor, dir, { strict: true });
    if (
      directory?.kind !== 'directory' ||
      directory.stats.uid !== process.getuid?.() ||
      ((directory.stats.mode & 0o777) !== 0o755 &&
        !(dir === tree && (directory.stats.mode & 0o777) === 0o700))
    )
      throw refused('tree_changed', at);
    const listing = await readdirNoFollow(anchor, dir, { strict: true });
    if (!listing) throw refused('tree_changed', at);
    for (const item of listing) {
      b.check();
      if (++count > b.limits.maxEntries)
        throw refused('entry_limit', undefined, b.limits.maxEntries);
      const rel = `${dir}/${item.name}`;
      const name = rel.slice(tree.length + 1);
      if (!validPath(item.name)) throw refused('tree_changed', name);
      const info = await lstatNoFollow(anchor, rel, { strict: true });
      if (info?.kind === 'directory') {
        if (!directories.has(name + '/')) throw refused('tree_changed', name);
        await verify(rel, depth + 1);
        continue;
      }
      if (info?.kind !== 'file' || info.stats.uid !== process.getuid?.())
        throw refused('tree_changed', name);
      bytes += info.stats.size;
      if (bytes > b.limits.maxBytes) throw refused('byte_limit', name, b.limits.maxBytes);
      const expected = tracked.get(name);
      if (!expected || (info.stats.mode & 0o7777) !== (expected.mode === '100755' ? 0o555 : 0o444))
        throw refused('tree_changed', name);
      const read = await readFileNoFollow(anchor, rel, { strict: true, maxBytes: expected.size });
      if (
        !read ||
        read.truncated ||
        read.data.length !== expected.size ||
        objectHash('blob', read.data, expected.oid.length) !== expected.oid
      )
        throw refused('tree_changed', name);
      seen.add(name);
    }
  }
  const present = await lstatNoFollow(anchor, tree, { strict: true });
  if (present) {
    await verify(tree, 0); // Refuse altered bytes, extra files, links and unsafe permissions.
    b.check();
    if (seen.size === entries.length && (present.stats.mode & 0o777) === 0o755) return;
  }
  // A missing tree or a valid subset left by a crashed publication is rebuilt privately.
  const stage = `${artifact}/stage-${randomUUID()}`;
  const retired = `${artifact}/incomplete-${randomUUID()}`;
  await ensureDirNoFollow(anchor, stage, { mode: 0o755 });
  try {
    for (const entry of entries) {
      b.check();
      const bytes = await git('blob', entry.oid, entry.size, entry.path);
      if (bytes.length !== entry.size) throw refused('invalid_object', entry.path);
      const parent = path.posix.dirname(entry.path);
      if (parent !== '.') await ensureDirNoFollow(anchor, `${stage}/${parent}`, { mode: 0o755 });
      await writeFileNoFollow(anchor, `${stage}/${entry.path}`, bytes, {
        mode: 'create-exclusive',
        fileMode: entry.mode === '100755' ? 0o555 : 0o444,
      });
    }
    b.check();
    if (present) await renameNoFollow(anchor, tree, retired, { noReplace: true });
    await renameNoFollow(anchor, stage, tree, { noReplace: true });
  } finally {
    await removeNoFollow(anchor, stage, { recursive: true });
    await removeNoFollow(anchor, retired, { recursive: true });
  }
  seen.clear();
  bytes = 0;
  count = 0;
  await verify(tree, 0);
  b.check();
  if (seen.size !== entries.length)
    throw refused('tree_changed', entries.find((e) => !seen.has(e.path))?.path);
}

/** Carries an error past `snapshotFailure`, unclassified. */
class SnapshotConsumerError extends Error {
  constructor(readonly original: unknown) {
    super();
  }
}
/** A database fault worth a retry is told apart only here: elsewhere the same codes come from git
 * or the filesystem. */
async function lookup<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    throw transientDatabaseFault(error) ? new SnapshotConsumerError(error) : error;
  }
}

export async function issueCommittedSnapshot(
  commitOid: string,
  opts: SnapshotOptions,
): Promise<CommittedSnapshotRef> {
  return (await issue(commitOid, opts)).ref;
}

/** Fetch/deepen must have returned before this call acquires its own task section. */
export async function issueScanCommittedSnapshot(commitOid: string, opts: SnapshotOptions) {
  const { ref, data } = await issue(commitOid, { ...opts, scanObjects: true });
  return { ref, tracked: data.entries.map((e) => e.path), omissions: data.omissions };
}
export async function issueTaskScanCommittedSnapshot(
  db: Database,
  taskId: string,
  commitOid: string,
) {
  return issueScanCommittedSnapshot(commitOid, await hostSnapshotOptions(db, taskId));
}

async function issue(commitOid: string, opts: SnapshotOptions) {
  try {
    return await owned(opts, (anchor, namespace) => {
      const b = budget(opts);
      return withObjects(
        opts,
        async (git) => {
          const data = await inventory(commitOid, opts, git, b);
          const ref: CommittedSnapshotRef = {
            version: 1,
            ...opts.scope,
            commitOid,
            treeOid: data.treeOid,
            inventoryId: randomUUID(),
            inventorySha256: hash(data.body),
          };
          const artifact = `${namespace}/${ref.inventoryId}`;
          await ensureDirNoFollow(anchor, artifact, { mode: 0o700 });
          await writeFileNoFollow(anchor, `${artifact}/inventory.json`, data.body, {
            mode: 'create-exclusive',
            fileMode: 0o400,
            durable: true,
          });
          await writeFileNoFollow(
            anchor,
            `${artifact}/object-source`,
            opts.scanObjects ? 'scan' : 'head',
            { mode: 'create-exclusive', fileMode: 0o400, durable: true },
          );
          await materialize(anchor, artifact, data.entries, git, b);
          return { ref, data };
        },
        b,
      );
    });
  } catch (error) {
    if (error instanceof SnapshotConsumerError) throw error;
    throw snapshotFailure(error, opts.scope.taskId, { commitOid });
  }
}

/** The stored inventory is the one the ref was issued with, or nothing. */
async function storedInventory(
  anchor: string,
  artifact: string,
  ref: CommittedSnapshotRef,
  maxBytes: number,
): Promise<string> {
  const stored = await readFileNoFollow(anchor, `${artifact}/inventory.json`, {
    strict: true,
    maxBytes,
  });
  if (stored?.truncated) throw refused('inventory_limit', undefined, maxBytes);
  if (!stored || hash(stored.data) !== ref.inventorySha256) throw new CommittedSnapshotError();
  return stored.data.toString('utf8');
}

function assertScope(ref: CommittedSnapshotRef, scope: Scope): void {
  for (const key of ['taskId', 'userId', 'repositoryId'] as const)
    if (ref[key] !== scope[key]) throw new CommittedSnapshotError();
}

export async function resolveCommittedSnapshots(
  refs: { snapshotRef?: unknown; baseSnapshotRef?: unknown },
  opts: SnapshotOptions,
  consume?: (snapshots: ResolvedCommittedSnapshots) => Promise<void>,
  cache?: SnapshotDispatchCache,
): Promise<ResolvedCommittedSnapshots | null> {
  try {
    const parsed = parseCommittedSnapshotRefs(refs);
    if (!parsed.snapshotRef) return null;
    return await owned(opts, async (anchor, namespace) => {
      const b = budget(opts);
      async function resolve(ref: CommittedSnapshotRef): Promise<ResolvedCommittedSnapshot> {
        b.check();
        assertScope(ref, opts.scope);
        const identity = JSON.stringify([
          opts.scope,
          opts.repositoryRoot,
          opts.storageRoot ?? storageRoot(),
          ref,
        ]);
        const cached = cache?.get(ref.inventoryId);
        if (cached) {
          if (cached.identity !== identity) throw new CommittedSnapshotError();
          return cached.snapshot;
        }
        const artifact = `${namespace}/${ref.inventoryId}`;
        const stored = await storedInventory(anchor, artifact, ref, b.maxInventoryBytes);
        const source = await readFileNoFollow(anchor, `${artifact}/object-source`, {
          strict: true,
          maxBytes: 4,
        });
        if (source && (source.truncated || !['head', 'scan'].includes(source.data.toString())))
          throw new CommittedSnapshotError();
        // Old HEAD artifacts predate this host-only marker and keep their original reader.
        return withObjects(
          { ...opts, scanObjects: source?.data.toString() === 'scan' },
          async (git) => {
            const data = await inventory(ref.commitOid, opts, git, b);
            if (data.treeOid !== ref.treeOid || data.body !== stored)
              throw new CommittedSnapshotError();
            await materialize(anchor, artifact, data.entries, git, b);
            const subpath = `${taskScratchSubpath(ref.userId, ref.taskId)}/committed-snapshots/${ref.inventoryId}/tree`;
            const snapshot = {
              subpath,
              workerRoot: path.join(opts.storageRoot ?? storageRoot(), subpath),
              tracked: new Set(data.entries.map((e) => e.path)),
              omissions: data.omissions,
            };
            cache?.set(ref.inventoryId, { identity, snapshot });
            return snapshot;
          },
          b,
        );
      }
      const snapshots = {
        target: await resolve(parsed.snapshotRef!),
        base: parsed.baseSnapshotRef ? await resolve(parsed.baseSnapshotRef) : null,
      };
      if (consume) {
        try {
          await consume(snapshots);
        } catch (cause) {
          throw new SnapshotConsumerError(cause);
        }
      }
      return snapshots;
    });
  } catch (error) {
    if (error instanceof SnapshotConsumerError) throw error;
    throw snapshotFailure(error, opts.scope.taskId, refs);
  }
}

/** DB ownership is authoritative; neither the reference nor a module may choose a filesystem root. */
async function taskSnapshotOptions(db: Database, taskId: string): Promise<SnapshotOptions> {
  const task = await lookup(
    db.query.tasks.findFirst({
      where: eq(schema.tasks.id, taskId),
      columns: { userId: true, repositoryId: true },
    }),
  );
  if (!task?.repositoryId) throw new CommittedSnapshotError();
  const repo = await lookup(
    db.query.repositories.findFirst({
      where: eq(schema.repositories.id, task.repositoryId),
      columns: { userId: true, storagePath: true, localPath: true },
    }),
  );
  if (!repo || repo.userId !== task.userId) throw new CommittedSnapshotError();
  const repositoryRoot =
    repo.storagePath ?? repo.localPath ?? path.join(storageRoot(), task.userId, task.repositoryId);
  return {
    repositoryRoot,
    scope: { taskId, userId: task.userId, repositoryId: task.repositoryId },
  };
}

async function hostSnapshotOptions(db: Database, taskId: string): Promise<SnapshotOptions> {
  try {
    return await taskSnapshotOptions(db, taskId);
  } catch (error) {
    if (error instanceof SnapshotConsumerError) throw error.original;
    throw snapshotFailure(error, taskId, {});
  }
}

/** `head` runs only for a task that owns a repository; its own errors pass through unclassified. */
export async function issueTaskCommittedSnapshot(
  db: Database,
  taskId: string,
  head: () => Promise<string>,
) {
  const opts = await hostSnapshotOptions(db, taskId);
  return issue(await head(), opts);
}

export async function readTaskSnapshotFile(
  db: Database,
  taskId: string,
  input: { ref: CommittedSnapshotRef; path: string; maxBytes: number },
): Promise<SnapshotFile> {
  const opts = await hostSnapshotOptions(db, taskId);
  const { ref, maxBytes } = input;
  try {
    return await owned(opts, async (anchor, namespace): Promise<SnapshotFile> => {
      assertScope(ref, opts.scope);
      const b = budget(opts);
      const artifact = `${namespace}/${ref.inventoryId}`;
      const body = await storedInventory(anchor, artifact, ref, b.maxInventoryBytes);
      const inventory = JSON.parse(body) as Record<string, unknown> & { entries: Entry[] };
      // The digest proves the bytes; the ref must also name this inventory's commit, tree and owner.
      for (const key of ['commitOid', 'treeOid', 'taskId', 'userId', 'repositoryId'] as const)
        if (inventory[key] !== ref[key]) throw new CommittedSnapshotError();
      const entry = inventory.entries.find((e) => e.path === input.path);
      if (!entry) return { status: 'not-tracked' };
      if (entry.size > maxBytes) return { status: 'too-large', bytes: entry.size, maxBytes };
      const read = await readFileNoFollow(anchor, `${artifact}/tree/${entry.path}`, {
        strict: true,
        maxBytes: entry.size,
      });
      if (
        !read ||
        read.truncated ||
        read.data.length !== entry.size ||
        objectHash('blob', read.data, entry.oid.length) !== entry.oid
      )
        throw new CommittedSnapshotError();
      return { status: 'ready', data: read.data };
    });
  } catch (error) {
    throw snapshotFailure(error, taskId, { snapshotRef: ref });
  }
}

export async function resolveTaskCommittedSnapshots(
  db: Database,
  taskId: string,
  refs: { snapshotRef?: unknown; baseSnapshotRef?: unknown },
  consume?: (snapshots: ResolvedCommittedSnapshots) => Promise<void>,
  cache?: SnapshotDispatchCache,
): Promise<ResolvedCommittedSnapshots | null> {
  try {
    const parsed = parseCommittedSnapshotRefs(refs);
    if (!parsed.snapshotRef) return null;
    return await resolveCommittedSnapshots(
      parsed,
      await taskSnapshotOptions(db, taskId),
      consume,
      cache,
    );
  } catch (error) {
    if (error instanceof SnapshotConsumerError) throw error.original;
    throw snapshotFailure(error, taskId, refs);
  }
}
