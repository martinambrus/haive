import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats, type Dirent, type Stats } from 'node:fs';
import {
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  readlink,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import { logger } from './logger/index.js';

/**
 * Link-refusing filesystem primitives for repository paths.
 *
 * Every function takes `(anchor, rel)`. The anchor is a trusted directory that may itself be
 * reached through links (a repository root under the storage volume, or a repository's
 * `localPath`); `rel` is a POSIX path below it in which NO component is ever followed. The worker
 * and the api run as root over trees that repositories and sandboxed agents write, so a path
 * resolved by name is a path they can redirect — a `realpath` check before the call is one more
 * resolution with one more window after it. These primitives resolve one component at a time
 * against a directory descriptor they hold, and check the result against the descriptor itself.
 *
 * Linux-only by construction. Node exposes no `*at` calls, so `openat(dirfd, name)` is spelled
 * `/proc/self/fd/<dirfd>/<name>`: the kernel resolves that magic link to the inode the descriptor
 * holds and looks `name` up inside it under the syscall's own no-follow rule (glibc emulates
 * `lchmod` the same way). `readlink('/proc/self/fd/<fd>')` then proves the held inode sits at
 * `<anchor>/<rel>`. A `/proc` read that fails is a refusal, never a check to skip.
 *
 * Anchors are `<storage>/<userId>/<repoId>` or a repository's `localPath` — never `.haive`, a
 * worktree or an uploads dir, because the sandbox mounts the whole repository root read-write.
 */

export type ContainmentReason =
  'invalid-path' | 'link' | 'not-directory' | 'not-regular-file' | 'out-of-tree' | 'unverifiable';

const REASON_TEXT: Record<ContainmentReason, string> = {
  'invalid-path': 'not a plain relative path',
  link: 'a symlink in the path',
  'not-directory': 'a path component is not a directory',
  'not-regular-file': 'not a regular file',
  'out-of-tree': 'resolved outside the anchor',
  unverifiable: 'could not be verified through /proc/self/fd',
};

/** A refused path. `at` is the rel of the component that was refused (`''` for the anchor), so a
 *  step can name the link in its own message; file contents never travel on it. Matched by `code`
 *  rather than `instanceof`, so a second copy of the module (two workspace builds) still matches. */
export class PathContainmentError extends Error {
  readonly code = 'EPATHCONTAINMENT' as const;

  constructor(
    readonly reason: ContainmentReason,
    readonly anchor: string,
    readonly rel: string,
    readonly at: string,
  ) {
    super(`${REASON_TEXT[reason]}: ${at === '' ? anchor : at}`);
    this.name = 'PathContainmentError';
  }
}

export function isPathContainmentError(
  err: unknown,
  reason?: ContainmentReason,
): err is PathContainmentError {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; reason?: unknown };
  return e.code === 'EPATHCONTAINMENT' && (reason === undefined || e.reason === reason);
}

/** A file judged under a private name that could not be moved back: it is still at `parkedAt`, and
 *  `code` is the errno of the move, so a caller that absorbs IO failures absorbs this one too.
 *  `cause` is the move's own error, or an AggregateError of what broke before it and that error. */
export class ParkedFileError extends Error {
  constructor(
    readonly rel: string,
    readonly parkedAt: string,
    readonly code: string | undefined,
    options?: ErrorOptions,
  ) {
    super(`${rel} could not be put back (${code ?? 'error'}); it is at ${parkedAt}`, options);
    this.name = 'ParkedFileError';
  }
}

/** A file whose bytes are not UTF-8, which a text edit would write back with U+FFFD in their place. */
export class NotUtf8Error extends Error {
  readonly code = 'ENOTUTF8' as const;

  constructor(readonly rel: string) {
    super(`${rel} is not valid UTF-8, so writing it back would change more than the edit`);
    this.name = 'NotUtf8Error';
  }
}

export function isNotUtf8Error(err: unknown): err is NotUtf8Error {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOTUTF8';
}

/** The text of `data`, or null when it is not UTF-8: a lenient decode turns the bad bytes into U+FFFD. */
export function decodeUtf8Strict(data: Buffer): string | null {
  return isUtf8(data) ? data.toString('utf8') : null;
}

/** `rel` as the primitives take it: relative, no `..`, no NUL; `.` and empty segments dropped, so
 *  `''` (or `.`) addresses the anchor itself. Throws `invalid-path` — the one refusal every mode
 *  throws, because it is a caller bug and never a property of the tree. */
export function toSafeRel(input: string): string {
  if (input.includes('\0') || path.posix.isAbsolute(input)) {
    throw new PathContainmentError('invalid-path', '', input, input);
  }
  const segs = input.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (segs.includes('..')) throw new PathContainmentError('invalid-path', '', input, input);
  return segs.join('/');
}

/** The rel of `absPath` under `anchor`, lexically. For call sites that hold an absolute path
 *  today: the trust still comes from the walk, this only turns the argument into the shape the
 *  walk takes. Throws `invalid-path` when `absPath` is not under `anchor`. */
export function relUnder(anchor: string, absPath: string): string {
  const rel = path.relative(path.resolve(anchor), path.resolve(absPath));
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new PathContainmentError('invalid-path', anchor, absPath, absPath);
  }
  return toSafeRel(rel);
}

// O_PATH is not in node:fs constants. This is Linux's generic value (x86_64 and aarch64 share
// it; alpha, sparc and parisc do not), so the module refuses to load anywhere else rather than
// open with a wrong bit set.
const O_PATH = 0o10000000;
if (process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64')) {
  throw new Error(
    `@haive/shared/fs-safe needs Linux x64/arm64 (O_PATH and /proc/self/fd); got ${process.platform}/${process.arch}`,
  );
}
const {
  O_RDONLY,
  O_RDWR,
  O_WRONLY,
  O_CREAT,
  O_EXCL,
  O_DIRECTORY,
  O_NOFOLLOW,
  O_NONBLOCK,
  O_NOCTTY,
} = constants;

const fdPath = (fd: number): string => `/proc/self/fd/${fd}`;
/** `openat(dirfd, name)` as a path: the magic link resolves to the held directory inode and
 *  `name` is looked up inside it, so nothing between the anchor and here is resolved by name. */
const at = (dirFd: number, name: string): string => `${fdPath(dirFd)}/${name}`;
const below = (real: string, name: string): string =>
  real === '/' ? `/${name}` : `${real}/${name}`;
/** A Node filesystem error's `code`, or undefined for anything that is not one. Exported because
 *  callers that turn an IO failure into a per-item outcome need the same test this module uses,
 *  and two copies of "is this an fs error" is the disagreement that makes one of them wrong. */
export const errno = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};
const closeQuietly = (fh: FileHandle): Promise<void> => fh.close().catch(() => undefined);
const segments = (rel: string): string[] => (rel === '' ? [] : rel.split('/'));

interface HeldDir {
  fh: FileHandle;
  /** The canonical path the walk expects the descriptor to be at. */
  real: string;
}

/** The held inode must still sit where the walk says it does — `out-of-tree` covers a directory
 *  renamed elsewhere inside the tree while held (an unlinked one reads ` (deleted)`). */
async function assertHeldAt(
  fh: FileHandle,
  expected: string,
  anchor: string,
  rel: string,
  atRel: string,
): Promise<void> {
  const real = await readlink(fdPath(fh.fd)).catch(() => null);
  if (real === expected) return;
  throw new PathContainmentError(
    real === null ? 'unverifiable' : 'out-of-tree',
    anchor,
    rel,
    atRel,
  );
}

export interface Owner {
  uid: number;
  gid: number;
}

export interface EnsureDirOptions {
  /** Mode for the directories THIS call creates; an existing one is left as it is. Applied with an
   *  explicit `chmod`, because `mkdir`'s mode argument is masked by the process umask. */
  mode?: number;
  /** Owner for the directories THIS call creates. The worker runs as root and the sandbox as uid
   *  1000, so a directory an agent must write has to be handed over explicitly. */
  owner?: Owner;
}

/** Opens the directory `segs` below the anchor one component at a time. Only the anchor may be
 *  followed; every later lookup is relative to the descriptor just opened, and `O_NOFOLLOW` with
 *  `O_DIRECTORY` answers ENOTDIR for a link (an `O_PATH` open never says ELOOP). The caller closes
 *  the returned handle. Errnos other than a refused component (ENOENT, EACCES) propagate.
 *
 *  With `create`, a missing segment is made rather than refused — and a segment this call creates
 *  is the only one whose mode and owner are touched, so an existing directory's permissions are
 *  never rewritten as a side effect of walking to something below it. `mkdir` never follows a final
 *  link (a live or dangling one answers EEXIST), and the reopen then refuses that link, so the
 *  create path cannot be redirected either. */
async function walkDir(
  anchor: string,
  rel: string,
  segs: string[],
  create?: EnsureDirOptions,
): Promise<HeldDir> {
  let fh = await open(anchor, O_PATH | O_DIRECTORY);
  let real = await readlink(fdPath(fh.fd)).catch(() => null);
  if (real === null) {
    await closeQuietly(fh);
    throw new PathContainmentError('unverifiable', anchor, rel, '');
  }
  for (const [i, seg] of segs.entries()) {
    const here = segs.slice(0, i + 1).join('/');
    let next: FileHandle;
    let made = false;
    try {
      next = await open(at(fh.fd, seg), O_PATH | O_DIRECTORY | O_NOFOLLOW);
    } catch (err) {
      const code = errno(err);
      if (code === 'ENOENT' && create) {
        try {
          // Created with the requested mode too, so a concurrent reader never sees it wider than
          // asked before the chmod below sets the exact bits the umask masked off.
          await mkdir(
            at(fh.fd, seg),
            create.mode === undefined ? undefined : { mode: create.mode & 0o777 },
          );
          made = true;
        } catch (mkErr) {
          if (errno(mkErr) !== 'EEXIST') {
            await closeQuietly(fh);
            throw mkErr;
          }
        }
        try {
          next = await open(at(fh.fd, seg), O_PATH | O_DIRECTORY | O_NOFOLLOW);
        } catch (reErr) {
          const reCode = errno(reErr);
          await closeQuietly(fh);
          if (reCode === 'ENOTDIR' || reCode === 'ELOOP') {
            throw new PathContainmentError('link', anchor, rel, here);
          }
          throw reErr;
        }
      } else {
        let reason: ContainmentReason | null = null;
        if (code === 'ENOTDIR' || code === 'ELOOP') {
          const st = await lstat(at(fh.fd, seg)).catch(() => null);
          reason = st?.isSymbolicLink() ? 'link' : 'not-directory';
        }
        await closeQuietly(fh);
        if (reason) throw new PathContainmentError(reason, anchor, rel, here);
        throw err;
      }
    }
    await closeQuietly(fh);
    fh = next;
    real = below(real, seg);
    if (made && create) {
      // Through `/proc/self/fd`, so both land on the inode just created rather than on whatever
      // the name resolves to now. Owner before mode: the kernel clears setuid on a chown.
      if (create.owner) {
        await chown(fdPath(fh.fd), create.owner.uid, create.owner.gid);
      }
      if (create.mode !== undefined) await chmod(fdPath(fh.fd), create.mode);
    }
  }
  try {
    await assertHeldAt(fh, real, anchor, rel, segs.join('/'));
  } catch (err) {
    await closeQuietly(fh);
    throw err;
  }
  return { fh, real };
}

const ABSENT = new Set(['ENOENT', 'ENOTDIR']);
/** Running out of descriptors is the process's condition, not a fact about the entry being read, so
 *  a listing that took it for absence would come back short without saying so. */
export const RESOURCE_LIMITS: ReadonlySet<string> = new Set(['EMFILE', 'ENFILE']);

/** Whether `err` is the process running out of descriptors: a fact about this process, never a
 *  fact about the path it was reading. */
export function isResourceLimitError(err: unknown): boolean {
  return RESOURCE_LIMITS.has(errno(err) ?? '');
}

/** The refusal rule for reads. `invalid-path` always throws; absence is `null`; a containment
 *  refusal is `null` unless `strict`, when it throws; any other errno is `null` when lenient and
 *  rethrown when strict, and an errno in `rethrow` is thrown in either mode. Mutations (later
 *  primitives) always throw. */
async function readResult<T>(
  strict: boolean | undefined,
  fn: () => Promise<T>,
  rethrow?: ReadonlySet<string>,
): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (rethrow?.has(errno(err) ?? '')) throw err;
    if (isPathContainmentError(err)) {
      if (strict || err.reason === 'invalid-path') throw err;
      return null;
    }
    if (ABSENT.has(errno(err) ?? '')) return null;
    if (strict) throw err;
    return null;
  }
}

export interface StrictOption {
  /** Throw containment refusals instead of folding them into `null`. Absence stays `null`. */
  strict?: boolean;
  /** Throw these errnos even when lenient; all other refusal and absence rules stay unchanged. */
  rethrow?: ReadonlySet<string>;
}

export type OpenMode = 'read' | 'read-write';

/** A descriptor on the regular file at `<anchor>/<rel>`, opened without following anything and
 *  verified through `/proc/self/fd` after the open, so a caller can stream from it or rewrite
 *  through it with no second path resolution. The `lstat` before the open plus `O_NONBLOCK` keep a
 *  FIFO or a device from ever being opened; `O_NOCTTY` keeps a terminal from becoming ours. */
/** The open half of every read, throwing rather than applying the refusal rule: the callers wrap
 *  it, so an open and a read of the same path cannot come to different verdicts. */
async function openVerified(anchor: string, safe: string, mode: OpenMode): Promise<FileHandle> {
  const segs = segments(safe);
  const leaf = segs.pop();
  if (leaf === undefined) throw new PathContainmentError('not-regular-file', anchor, safe, '');
  const dir = await walkDir(anchor, safe, segs);
  try {
    const st = await lstat(at(dir.fh.fd, leaf));
    if (st.isSymbolicLink()) throw new PathContainmentError('link', anchor, safe, safe);
    if (!st.isFile()) throw new PathContainmentError('not-regular-file', anchor, safe, safe);
    const flags = (mode === 'read' ? O_RDONLY : O_RDWR) | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY;
    let fh: FileHandle;
    try {
      fh = await open(at(dir.fh.fd, leaf), flags);
    } catch (err) {
      if (errno(err) === 'ELOOP') throw new PathContainmentError('link', anchor, safe, safe);
      throw err;
    }
    try {
      if (!(await fh.stat()).isFile()) {
        throw new PathContainmentError('not-regular-file', anchor, safe, safe);
      }
      await assertHeldAt(fh, below(dir.real, leaf), anchor, safe, safe);
      return fh;
    } catch (err) {
      await closeQuietly(fh);
      throw err;
    }
  } finally {
    await closeQuietly(dir.fh);
  }
}

export function openFileNoFollow(
  anchor: string,
  rel: string,
  mode: OpenMode,
  opts?: StrictOption,
): Promise<FileHandle | null>;
/** Creating is a MUTATION, so this overload never returns `null`: it either hands back a descriptor
 *  on a file it just created or it throws. */
export function openFileNoFollow(
  anchor: string,
  rel: string,
  mode: 'create-exclusive',
  opts?: CreateExclusiveOptions,
): Promise<FileHandle>;
export async function openFileNoFollow(
  anchor: string,
  rel: string,
  mode: OpenMode | 'create-exclusive',
  opts: StrictOption & CreateExclusiveOptions = {},
): Promise<FileHandle | null> {
  if (mode === 'create-exclusive') return createExclusive(anchor, rel, opts);
  const safe = toSafeRel(rel);
  return readResult(opts.strict, () => openVerified(anchor, safe, mode), opts.rethrow);
}

/** A readable descriptor on the DIRECTORY at `<anchor>/<rel>`, opened without following anything
 *  and verified through `/proc/self/fd`. What a caller hands a child process as a slot
 *  (`/proc/self/fd/N` there) instead of a path the child would resolve by name, and what it can
 *  `fchown` first. Strict: absence, a link and a non-directory all throw, as does an empty `rel` —
 *  the anchor itself is never handed out. The caller closes it. */
export async function openDirNoFollow(anchor: string, rel: string): Promise<FileHandle> {
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (leaf === undefined) throw new PathContainmentError('invalid-path', anchor, safe, '');
  const dir = await walkDir(anchor, safe, segs);
  try {
    let fh: FileHandle;
    try {
      fh = await open(at(dir.fh.fd, leaf), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } catch (err) {
      const code = errno(err);
      if (code === 'ENOTDIR' || code === 'ELOOP') {
        const st = await lstat(at(dir.fh.fd, leaf)).catch(() => null);
        throw new PathContainmentError(
          st?.isSymbolicLink() ? 'link' : 'not-directory',
          anchor,
          safe,
          safe,
        );
      }
      throw err;
    }
    try {
      await assertHeldAt(fh, below(dir.real, leaf), anchor, safe, safe);
      return fh;
    } catch (err) {
      await closeQuietly(fh);
      throw err;
    }
  } finally {
    await closeQuietly(dir.fh);
  }
}

export interface ReadOptions extends StrictOption {
  /** Stop after this many bytes; `truncated` says so. A prompt or a preview never needs more than
   *  its own cap, and a small file swapped for a huge one must not exhaust memory. */
  maxBytes?: number;
}

export interface ReadResult {
  data: Buffer;
  /** The file's full size, whether or not `data` holds all of it. */
  size: number;
  truncated: boolean;
}

/** The whole read — open, size, allocation and the read loop — runs under the refusal rule, not
 *  just the open: an uncapped read of an untrusted file can fail after it (a size past Node's
 *  maximum buffer length makes the allocation throw), and a lenient caller must see that as
 *  `null` rather than a step failure. Pass `maxBytes` wherever a bound is known. */
export async function readFileNoFollow(
  anchor: string,
  rel: string,
  opts: ReadOptions = {},
): Promise<ReadResult | null> {
  const safe = toSafeRel(rel);
  return readResult(
    opts.strict,
    async () => {
      const fh = await openVerified(anchor, safe, 'read');
      try {
        const size = (await fh.stat()).size;
        const want = Math.min(size, opts.maxBytes ?? Number.POSITIVE_INFINITY);
        const buf = Buffer.allocUnsafe(want);
        let filled = 0;
        while (filled < want) {
          const { bytesRead } = await fh.read(buf, filled, want - filled, filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return {
          data: filled === want ? buf : buf.subarray(0, filled),
          size,
          truncated: size > want,
        };
      } finally {
        await closeQuietly(fh);
      }
    },
    opts.rethrow,
  );
}

export async function readTextNoFollow(
  anchor: string,
  rel: string,
  opts: ReadOptions = {},
): Promise<string | null> {
  const read = await readFileNoFollow(anchor, rel, opts);
  return read === null ? null : read.data.toString('utf8');
}

export interface ReadDirOptions extends StrictOption {
  /** Refuse undecodable raw names; requires maxEntries to keep the listing bounded. */
  strictNames?: boolean;
  /** Skip an undecodable entry and count it without exposing raw bytes. Requires strictNames. */
  onInvalidName?: () => void;
  /** Bound allocation by iterating the held directory. Exceeding the cap refuses the whole
   * listing (EDIRENTRYLIMIT when strict, null otherwise), never returns an incomplete prefix. */
  maxEntries?: number;
}

/** Entries of the directory at `<anchor>/<relDir>` (`''` for the anchor). The listing reopens the
 *  held inode through `/proc/self/fd`, so `Dirent.parentPath` is that `/proc` path: callers join
 *  `entry.name` onto their own rel, never read the parent off the entry. */
export async function readdirNoFollow(
  anchor: string,
  relDir: string,
  opts: ReadDirOptions = {},
): Promise<Dirent[] | null> {
  const safe = toSafeRel(relDir);
  if (opts.strictNames && opts.maxEntries === undefined)
    throw new RangeError('strictNames requires maxEntries');
  if (
    opts.maxEntries !== undefined &&
    (!Number.isSafeInteger(opts.maxEntries) || opts.maxEntries < 0)
  ) {
    throw new RangeError('maxEntries must be a nonnegative safe integer');
  }
  return readResult(
    opts.strict,
    async () => {
      const dir = await walkDir(anchor, safe, segments(safe));
      try {
        if (opts.maxEntries !== undefined) {
          const entries: Dirent[] = [];
          // latin1 preserves every raw filename byte, unlike UTF-8's replacement decoding.
          const listing = await opendir(fdPath(dir.fh.fd), {
            bufferSize: 32,
            encoding: opts.strictNames ? 'latin1' : 'utf8',
          });
          // The async iterator closes the listing on completion, early return, or throw.
          let visited = 0;
          for await (const entry of listing) {
            if (visited++ === opts.maxEntries) {
              throw Object.assign(
                new Error(`Directory ${safe || '.'} exceeds the ${opts.maxEntries}-entry limit`),
                { code: 'EDIRENTRYLIMIT' },
              );
            }
            if (opts.strictNames) {
              const decoded = decodeUtf8Strict(Buffer.from(entry.name, 'latin1'));
              if (decoded === null) {
                if (!opts.onInvalidName) throw new NotUtf8Error(safe);
                opts.onInvalidName();
                continue;
              }
              entry.name = decoded;
            }
            entries.push(entry);
          }
          return entries;
        }
        return await readdir(fdPath(dir.fh.fd), { withFileTypes: true });
      } finally {
        await closeQuietly(dir.fh);
      }
    },
    opts.rethrow,
  );
}

export interface WalkFilesOptions {
  /** Names excluded at every level, before entering a directory or examining a file. */
  skipNames?: readonly string[];
}

/** The lenient rule for entries below a held directory, for a listing that must not come back short:
 *  an entry that is absent or refused reads as `null`, but a resource limit is thrown. */
const readListed = <T>(fn: () => Promise<T>): Promise<T | null> =>
  readResult(false, fn, RESOURCE_LIMITS);

/** Whether the held directory is still at the path it was opened at. */
const stillHeld = (dir: HeldDir, anchor: string, dirRel: string): Promise<boolean> =>
  assertHeldAt(dir.fh, dir.real, anchor, dirRel, dirRel).then(
    () => true,
    () => false,
  );

/** `lstat` of `name` below a held directory that is first verified to still sit at `dirRel`.
 *  `undefined` when the directory has moved, so nothing below it can be trusted; `null` when the
 *  entry is gone or refused. */
async function lstatHeld(
  dir: HeldDir,
  anchor: string,
  dirRel: string,
  name: string,
): Promise<Stats | null | undefined> {
  if (!(await stillHeld(dir, anchor, dirRel))) return undefined;
  return readListed(() => lstat(at(dir.fh.fd, name)));
}

/** How many levels below its start directory the walk enters (the start itself is level 0). It holds
 *  one `O_PATH` descriptor per level, so the bound is also its descriptor budget: 128 levels is a
 *  small part of even a 1024-descriptor soft limit, and nearly ten times the deepest directory in
 *  this repository's checkout with `node_modules` (13 levels, measured). `PATH_MAX` would end a walk
 *  near 2000 levels anyway, and only a tree built to exhaust descriptors comes close to this. */
export const WALK_MAX_DEPTH = 128;

/** The walk met a directory below WALK_MAX_DEPTH levels. Matched by `code`, never by its message,
 *  which is for a log. */
export class WalkDepthError extends Error {
  readonly code = 'EWALKDEPTH' as const;

  constructor(start: string) {
    super(`Directory ${start || '.'} nests deeper than the ${WALK_MAX_DEPTH}-level limit`);
    this.name = 'WalkDepthError';
  }
}

export function isWalkDepthError(err: unknown): err is WalkDepthError {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'EWALKDEPTH'
  );
}

/** Sorted depth-first regular files, relative to relDir, with sizes. Holds each directory while
 * reading its entries instead of resolving each file from the anchor. Links, FIFOs, sockets and
 * devices are never opened and cost no syscall; a missing or refused directory contributes nothing
 * (there is no strict mode). Each directory or file examined is first checked to still sit where the
 * walk expects it. A listing is never short because of a resource limit: running out of descriptors
 * (EMFILE, ENFILE) and a directory deeper than WALK_MAX_DEPTH levels (a WalkDepthError) are thrown.
 * Drive it with `for await` or call `return()`: breaking out of it, or a throw in the loop body,
 * closes every held descriptor, but a generator dropped after a manual `next()` keeps them. */
export async function* walkFilesNoFollow(
  anchor: string,
  relDir: string,
  opts: WalkFilesOptions = {},
): AsyncGenerator<{ path: string; size: number }> {
  const safe = toSafeRel(relDir);
  const skip = new Set(opts.skipNames);
  const root = await readListed(() => walkDir(anchor, safe, segments(safe)));
  if (root === null) return;
  async function* visit(
    dir: HeldDir,
    dirRel: string,
    outputRel: string,
    depth: number,
  ): AsyncGenerator<{ path: string; size: number }> {
    try {
      const entries = await readListed(async () => {
        await assertHeldAt(dir.fh, dir.real, anchor, dirRel, dirRel);
        return readdir(fdPath(dir.fh.fd), { withFileTypes: true });
      });
      if (entries === null) return;
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (skip.has(entry.name)) continue;
        const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
        const childOutput = outputRel ? `${outputRel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (depth >= WALK_MAX_DEPTH) throw new WalkDepthError(safe);
          if (!(await stillHeld(dir, anchor, dirRel))) return;
          const child = await readListed(async () => {
            const fh = await open(at(dir.fh.fd, entry.name), O_PATH | O_DIRECTORY | O_NOFOLLOW);
            const real = below(dir.real, entry.name);
            try {
              await assertHeldAt(fh, real, anchor, childRel, childRel);
              return { fh, real };
            } catch (err) {
              await closeQuietly(fh);
              throw err;
            }
          });
          if (child !== null) yield* visit(child, childRel, childOutput, depth + 1);
        } else if (entry.isFile()) {
          const stats = await lstatHeld(dir, anchor, dirRel, entry.name);
          if (stats === undefined) return;
          if (stats?.isFile()) yield { path: childOutput, size: Number(stats.size) };
        }
      }
    } finally {
      await closeQuietly(dir.fh);
    }
  }
  yield* visit(root, safe, '', 0);
}

export interface ListedEntry {
  name: string;
  isDirectory: boolean;
  /** The size of a regular file; `null` for anything else (a link included, which is neither a file
   *  nor a directory here), and for a file whose size was refused or that has gone. */
  size: number | null;
}

/** The entries of the directory at `<anchor>/<relDir>` in directory order, one level, each regular
 *  file with its size. The sizes are read through the held directory, each after checking it still
 *  sits where it was opened, instead of resolving every file from the anchor again. Strict, like
 *  `openDirNoFollow`: a link or a non-directory in the path throws and a missing directory is
 *  `null`. Running out of descriptors (EMFILE, ENFILE) throws rather than reading as `size: null`. */
export async function readdirSizesNoFollow(
  anchor: string,
  relDir: string,
): Promise<ListedEntry[] | null> {
  const safe = toSafeRel(relDir);
  return readResult(true, async () => {
    const dir = await walkDir(anchor, safe, segments(safe));
    try {
      const entries = await readdir(fdPath(dir.fh.fd), { withFileTypes: true });
      const listed: ListedEntry[] = [];
      for (const entry of entries) {
        const stats = entry.isFile() ? await lstatHeld(dir, anchor, safe, entry.name) : null;
        listed.push({
          name: entry.name,
          isDirectory: entry.isDirectory(),
          size: stats?.isFile() ? stats.size : null,
        });
      }
      return listed;
    } finally {
      await closeQuietly(dir.fh);
    }
  });
}

export type EntryKind = 'file' | 'directory' | 'symlink' | 'other';

export interface EntryInfo<S extends Stats | BigIntStats = Stats> {
  kind: EntryKind;
  stats: S;
}

function describe<S extends Stats | BigIntStats>(stats: S): EntryInfo<S> {
  const kind: EntryKind = stats.isSymbolicLink()
    ? 'symlink'
    : stats.isDirectory()
      ? 'directory'
      : stats.isFile()
        ? 'file'
        : 'other';
  return { kind, stats };
}

/** What sits at `<anchor>/<rel>` without following it; `null` when nothing does. The one read that
 *  reports a link instead of refusing it, so a caller can decide what to say about one.
 *  Use bigint for device/inode identities: Number stats can round large inode numbers. */
export function lstatNoFollow(
  anchor: string,
  rel: string,
  opts: StrictOption & { bigint: true },
): Promise<EntryInfo<BigIntStats> | null>;
export function lstatNoFollow(
  anchor: string,
  rel: string,
  opts?: StrictOption & { bigint?: false },
): Promise<EntryInfo | null>;
export async function lstatNoFollow(
  anchor: string,
  rel: string,
  opts: StrictOption & { bigint?: boolean } = {},
): Promise<EntryInfo<Stats | BigIntStats> | null> {
  const safe = toSafeRel(rel);
  return readResult(
    opts.strict,
    async () => {
      const segs = segments(safe);
      const leaf = segs.pop();
      const dir = await walkDir(anchor, safe, segs);
      try {
        return describe(
          leaf === undefined
            ? await dir.fh.stat({ bigint: opts.bigint ?? false })
            : await lstat(at(dir.fh.fd, leaf), { bigint: opts.bigint ?? false }),
        );
      } finally {
        await closeQuietly(dir.fh);
      }
    },
    opts.rethrow,
  );
}

/**
 * Create `<anchor>/<relDir>` and any missing parent, following nothing.
 *
 * A MUTATION, so the refusal rule is the strict one: a link anywhere in the path throws rather than
 * reading as absent. That is the whole difference from `mkdir(p, { recursive: true })`, which
 * follows every intermediate component and would create the tail inside whatever a planted link
 * points at. `mode` and `owner` apply only to the directories this call creates, so walking to a
 * deep path never rewrites the permissions of a directory that was already there.
 */
export async function ensureDirNoFollow(
  anchor: string,
  relDir: string,
  opts: EnsureDirOptions = {},
): Promise<void> {
  const safe = toSafeRel(relDir);
  const dir = await walkDir(anchor, safe, segments(safe), opts);
  await closeQuietly(dir.fh);
}

export interface CopyFileOptions extends EnsureDirOptions {
  /** Create the destination's missing parent directories (with `mode`/`owner` where given), the way
   *  `mkdir -p` would — except that a link in the chain is refused rather than followed. */
  createParents?: boolean;
  /** Refuse an existing destination with EEXIST instead of replacing it (default true). The
   *  exclusive create is what makes that refusal race-free — and it treats a planted link at the
   *  destination as "already there", so nothing is written through one. */
  noReplace?: boolean;
  /** Copy the source's permission bits (default true), setuid/setgid/sticky excluded. */
  preserveMode?: boolean;
  /** Refuse a source larger than this. */
  maxBytes?: number;
}

/**
 * Copy `<srcAnchor>/<srcRel>` to `<destAnchor>/<destRel>` without following a link on either side.
 *
 * Both ends are the problem this solves. The source is read through the same verified descriptor
 * `readFileNoFollow` uses, so a link there copies nothing (and a FIFO cannot stall the copy). The
 * destination is created with `O_CREAT|O_EXCL|O_NOFOLLOW`, so an existing entry — including a
 * dangling link, which `stat` reports as absent and `copyFile` would happily write through —
 * answers EEXIST rather than being followed. The bytes move in chunks through the two descriptors,
 * never by path.
 */
export async function copyFileNoFollow(
  srcAnchor: string,
  srcRel: string,
  destAnchor: string,
  destRel: string,
  opts: CopyFileOptions = {},
): Promise<void> {
  const safeSrc = toSafeRel(srcRel);
  const safeDest = toSafeRel(destRel);
  const destSegs = segments(safeDest);
  const leaf = destSegs.pop();
  if (leaf === undefined) {
    throw new PathContainmentError('invalid-path', destAnchor, destRel, destRel);
  }
  if (opts.noReplace === false) {
    // Not implemented rather than silently ignored: replacing a file safely needs the temp+rename
    // dance, which belongs with the write primitives.
    throw new Error('copyFileNoFollow: replacing an existing destination is not supported yet');
  }

  const src = await openVerified(srcAnchor, safeSrc, 'read');
  try {
    const size = (await src.stat()).size;
    if (opts.maxBytes !== undefined && size > opts.maxBytes) {
      throw new PathContainmentError('not-regular-file', srcAnchor, srcRel, srcRel);
    }
    const srcMode = (await src.stat()).mode & 0o777;
    const dir = await walkDir(
      destAnchor,
      safeDest,
      destSegs,
      opts.createParents ? { mode: opts.mode, owner: opts.owner } : undefined,
    );
    let dest: FileHandle;
    try {
      dest = await open(
        at(dir.fh.fd, leaf),
        O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NOCTTY,
        0o600,
      );
    } finally {
      await closeQuietly(dir.fh);
    }
    let ok = false;
    try {
      const buf = Buffer.allocUnsafe(Math.min(size || 1, 64 * 1024));
      let pos = 0;
      for (;;) {
        const { bytesRead } = await src.read(buf, 0, buf.length, pos);
        if (bytesRead === 0) break;
        // The size check above read one stat; a writer can keep appending after it.
        if (opts.maxBytes !== undefined && pos + bytesRead > opts.maxBytes) {
          throw new PathContainmentError('not-regular-file', srcAnchor, srcRel, srcRel);
        }
        let written = 0;
        while (written < bytesRead) {
          const res = await dest.write(buf, written, bytesRead - written, pos + written);
          written += res.bytesWritten;
        }
        pos += bytesRead;
      }
      await dest.chmod(
        opts.preserveMode === false ? (opts.mode ?? 0o644) : srcMode || (opts.mode ?? 0o644),
      );
      if (opts.owner) await dest.chown(opts.owner.uid, opts.owner.gid);
      ok = true;
    } finally {
      // A half-written destination is worse than none: the caller was told the copy failed, and a
      // truncated `.env` reads as a valid one.
      if (ok) await closeQuietly(dest);
      else await removeCreated(destAnchor, safeDest, dest).catch(() => undefined);
    }
  } finally {
    await closeQuietly(src);
  }
}

/** An `O_PATH` handle on `<anchor>/<rel>` (the anchor itself when `rel` is empty) plus its stats,
 *  for a metadata change and nothing else. `O_PATH` is what makes this work at all on the paths a
 *  repair has to reach: it needs no read or write permission, so a 0200 or 0000 entry is still
 *  addressable, and it never really opens the file, so a FIFO cannot stall and a device node cannot
 *  be touched. `O_PATH|O_NOFOLLOW` on a symlink SUCCEEDS and yields the link itself rather than
 *  ELOOP, which is why the refusal below reads the fstat instead of catching an errno. */
async function openForMeta(
  anchor: string,
  safe: string,
  rel: string,
): Promise<{ fh: FileHandle; stats: Stats }> {
  const segs = segments(safe);
  const leaf = segs.pop();
  const dir = await walkDir(anchor, safe, segs);
  // `rel === ''` addresses the anchor, and the walk already verified that handle.
  if (leaf === undefined) return { fh: dir.fh, stats: await dir.fh.stat() };
  try {
    const fh = await open(at(dir.fh.fd, leaf), O_PATH | O_NOFOLLOW);
    try {
      const stats = await fh.stat();
      if (stats.isSymbolicLink()) throw new PathContainmentError('link', anchor, rel, safe);
      await assertHeldAt(fh, below(dir.real, leaf), anchor, rel, safe);
      return { fh, stats };
    } catch (err) {
      await closeQuietly(fh);
      throw err;
    }
  } finally {
    await closeQuietly(dir.fh);
  }
}

/**
 * Set the mode of `<anchor>/<rel>`, following nothing.
 *
 * A MUTATION: a link anywhere in the path throws instead of reading as absent. The callback form
 * takes the current permission bits so a caller can express `u+rwX` — a relative change — without a
 * second stat of its own, and without the by-name `chmod` that shell form performs.
 */
export async function chmodNoFollow(
  anchor: string,
  rel: string,
  mode: number | ((current: number, isDir: boolean) => number),
): Promise<void> {
  const safe = toSafeRel(rel);
  const { fh, stats } = await openForMeta(anchor, safe, rel);
  try {
    const current = stats.mode & 0o7777;
    const want = (typeof mode === 'number' ? mode : mode(current, stats.isDirectory())) & 0o7777;
    if (want !== current) await chmod(fdPath(fh.fd), want);
  } finally {
    await closeQuietly(fh);
  }
}

/** Set the owner of `<anchor>/<rel>`, following nothing. A MUTATION, so a link throws. */
export async function chownNoFollow(anchor: string, rel: string, owner: Owner): Promise<void> {
  const safe = toSafeRel(rel);
  const { fh, stats } = await openForMeta(anchor, safe, rel);
  try {
    if (stats.uid !== owner.uid || stats.gid !== owner.gid) {
      await chown(fdPath(fh.fd), owner.uid, owner.gid);
    }
  } finally {
    await closeQuietly(fh);
  }
}

export interface ApplyTreeOptions {
  owner?: Owner;
  /** Excluded anchor-relative entries and their descendants are neither visited nor counted. */
  exclude?: (rel: string) => boolean;
  /** Receives the entry's current permission bits and whether it is a directory, so GNU's capital-X
   *  can be expressed: `u+rwX` is `m | 0o600 | ((isDir || m & 0o111) ? 0o100 : 0)`. */
  mode?: (current: number, isDir: boolean) => number;
}

export interface ApplyTreeResult {
  /** Entries visited, the tree root included. */
  entries: number;
  changed: number;
  /** Links found and left alone. Reported rather than silent: on a tree that has any, the caller's
   *  "everything under here is now uid N" is not true of those paths. */
  linksSkipped: number;
}

const APPLY_TREE_CONCURRENCY = 32;

const STALE_TEMP_MS = 60 * 60 * 1000;
const SWEEP_MAX_TEMPS = 32;
const SWEEP_MAX_ENTRIES = 4096;
/** Where each directory's next sweep starts, so one larger than the window is covered across writes. */
const sweepCursors = new Map<string, number>();
const SWEEP_CURSORS_MAX = 1024;
/** Linux's PID_MAX_LIMIT: pid_max wraps there, so every process.pid is below it. */
const PID_MAX = 4_194_304;
const TEMP_SUFFIX =
  /^[1-9]\d*-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function wantedOwner(stats: Stats, opts: ApplyTreeOptions): Owner | null {
  if (!opts.owner) return null;
  return stats.uid === opts.owner.uid && stats.gid === opts.owner.gid ? null : opts.owner;
}

function wantedMode(stats: Stats, isDir: boolean, opts: ApplyTreeOptions): number | null {
  if (!opts.mode) return null;
  const current = stats.mode & 0o7777;
  const want = opts.mode(current, isDir) & 0o7777;
  return want === current ? null : want;
}

const needsApply = (stats: Stats, isDir: boolean, opts: ApplyTreeOptions): boolean =>
  wantedOwner(stats, opts) !== null || wantedMode(stats, isDir, opts) !== null;

/** Owner BEFORE mode: the kernel clears setuid and setgid on a chown, so the opposite order can
 *  hand back a tree whose modes are not the ones this call just set. */
async function applyMeta(
  fh: FileHandle,
  stats: Stats,
  isDir: boolean,
  opts: ApplyTreeOptions,
): Promise<boolean> {
  const owner = wantedOwner(stats, opts);
  const mode = wantedMode(stats, isDir, opts);
  if (owner) await chown(fdPath(fh.fd), owner.uid, owner.gid);
  if (mode !== null) await chmod(fdPath(fh.fd), mode);
  return owner !== null || mode !== null;
}

/** Bounded fan-out over one directory's entries. The first failure stops the workers and is
 *  rethrown; without the latch the remaining promises would reject unobserved. */
async function forEachBounded<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: unknown;
  let failed = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (failed || next >= items.length) return;
      const item = items[next];
      next += 1;
      if (item === undefined) return;
      try {
        await fn(item);
      } catch (err) {
        if (!failed) {
          failed = true;
          failure = err;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failure;
}

async function applyTreeAt(
  dirRel: string,
  dirFh: FileHandle,
  dirStats: Stats,
  opts: ApplyTreeOptions,
  acc: ApplyTreeResult,
): Promise<void> {
  acc.entries += 1;
  if (await applyMeta(dirFh, dirStats, true, opts)) acc.changed += 1;

  const names = await readdir(fdPath(dirFh.fd));
  const dirs: string[] = [];

  // One `lstat` decides everything about an entry, so a tree that already matches costs exactly
  // that per entry and no open at all — this runs on repositories with 100k+ entries, repeatedly.
  await forEachBounded(names, APPLY_TREE_CONCURRENCY, async (name) => {
    if (opts.exclude?.(dirRel ? `${dirRel}/${name}` : name)) return;
    const st = await lstat(at(dirFh.fd, name)).catch((err: unknown) => {
      if (ABSENT.has(errno(err) ?? '')) return null;
      throw err;
    });
    if (st === null) return;
    if (st.isSymbolicLink()) {
      acc.linksSkipped += 1;
      return;
    }
    if (st.isDirectory()) {
      dirs.push(name);
      return;
    }
    acc.entries += 1;
    if (!needsApply(st, false, opts)) return;
    const fh = await open(at(dirFh.fd, name), O_PATH | O_NOFOLLOW);
    try {
      // Re-read through the descriptor: an entry swapped for a link since the lstat is skipped
      // rather than chmodded. It cannot have been swapped for something OUTSIDE the tree, because
      // the lookup ran inside the directory this call holds open.
      const fresh = await fh.stat();
      if (fresh.isSymbolicLink()) {
        acc.linksSkipped += 1;
        return;
      }
      if (await applyMeta(fh, fresh, false, opts)) acc.changed += 1;
    } finally {
      await closeQuietly(fh);
    }
  });

  // Depth-first and sequential, so the descriptors held at once are the tree's DEPTH and not its
  // width; the bounded pass above is where the concurrency is spent.
  for (const name of dirs) {
    let child: FileHandle;
    try {
      child = await open(at(dirFh.fd, name), O_PATH | O_DIRECTORY | O_NOFOLLOW);
    } catch (err) {
      const code = errno(err);
      if (code === 'ENOTDIR' || code === 'ELOOP') {
        acc.linksSkipped += 1;
        continue;
      }
      if (ABSENT.has(code ?? '')) continue;
      throw err;
    }
    try {
      await applyTreeAt(dirRel ? `${dirRel}/${name}` : name, child, await child.stat(), opts, acc);
    } finally {
      await closeQuietly(child);
    }
  }
}

/**
 * Apply owner and/or mode to `<anchor>/<relDir>` and everything under it, following nothing.
 *
 * This replaces every `chown -R` / `chmod -R` shell-out, and the reason is that the two tools this
 * code runs under do not agree. Production is BusyBox, where `chmod` at depth 0 changes a link's
 * TARGET and the recursion is by path; CI is GNU coreutils, where `chmod -R` follows a linked
 * argument through `FTS_COMFOLLOW`. So no test on CI can tell you what production does, and neither
 * behaviour is the one wanted here. Links are skipped and COUNTED instead — Linux ignores a link's
 * own permission bits, so nothing is lost by not touching them, and the count is what tells a
 * caller its blanket statement has exceptions.
 *
 * A MUTATION: a link on the way to `relDir` throws rather than reading as absent.
 */
export async function applyTreeNoFollow(
  anchor: string,
  relDir: string,
  opts: ApplyTreeOptions = {},
): Promise<ApplyTreeResult> {
  const safe = toSafeRel(relDir);
  const acc: ApplyTreeResult = { entries: 0, changed: 0, linksSkipped: 0 };
  if (opts.exclude?.(safe)) return acc;
  const dir = await walkDir(anchor, safe, segments(safe));
  try {
    await applyTreeAt(safe, dir.fh, await dir.fh.stat(), opts, acc);
  } finally {
    await closeQuietly(dir.fh);
  }
  return acc;
}

/** The directory at a removal's leaf no longer has the authorized identity. No contents
 *  of the replacement are touched. Match by code across workspace module builds. */
export class DirectoryIdentityError extends Error {
  readonly code = 'EDIRECTORYIDENTITY' as const;

  constructor(readonly rel: string) {
    super(`Directory identity changed before removal: ${rel}`);
    this.name = 'DirectoryIdentityError';
  }
}

export interface RemoveOptions {
  /** Remove only this directory inode. A different inode or a symlink leaf raises
   *  DirectoryIdentityError before any removal; an absent leaf still returns false.
   *  Contents are deleted through the verified held descriptor. The final name-based
   *  rmdir is preceded by another identity check (Node has no identity-bound rmdir).
   *  The residual race can remove one EMPTY directory of the wrong identity at worst:
   *  rmdir fails with ENOTEMPTY on a non-empty directory or ENOTDIR on a symlink. */
  expectedDirectory?: FileIdentity;
  /** Delete a directory's contents as well. Without it a non-empty directory fails ENOTEMPTY, as
   *  `rmdir` does. */
  recursive?: boolean;
  /** On EACCES/EPERM, grant the blocking DIRECTORY `u+rwx` once and retry. Drupal ships
   *  `sites/default` at 0555, where nothing may unlink inside it; this replaces the `chmod -R u+w`
   *  that a removal used to shell out to. */
  repairPermissions?: boolean;
  /**
   * Called once for each entry actually unlinked or rmdir'ed.
   *
   * Exists so a caller can tell a recursive removal that failed HAVING DELETED SOMETHING from one
   * that failed before touching anything — a distinction the thrown error cannot carry and the
   * return value never reaches, since a throw skips it. `walkDir`, the leaf `lstat` and
   * `removeChild`'s own `open` all raise before the first unlink, so "the call threw" and "the
   * tree changed" are independent facts. The onboarding reset needs both: superseding over an
   * INTACT tree is unrecoverable, and reporting an untouched tree over a HALF-DELETED one is
   * equally wrong in the other direction.
   *
   * Optional and unused by every other caller, so it changes nothing for them.
   */
  onRemoved?: (rel: string) => void;
}

/** Retry one operation after granting `u+rwx` on the directory that refused it. The chmod goes
 *  through the held descriptor, so it lands on the inode this call is working in rather than on
 *  whatever the name resolves to by the time the retry runs. */
async function withRepair<T>(
  dirFh: FileHandle,
  opts: RemoveOptions,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const code = errno(err);
    if (!opts.repairPermissions || (code !== 'EACCES' && code !== 'EPERM')) throw err;
    const st = await dirFh.stat();
    await chmod(fdPath(dirFh.fd), (st.mode & 0o7777) | 0o700);
    return await fn();
  }
}

/** Empty the directory `dirFh` holds. ENOTEMPTY is re-scanned rather than trusted: a concurrent
 *  writer can add an entry between the listing and the `rmdir`, and three passes is enough for that
 *  while still terminating on a directory something is actively filling. */
async function removeDirContents(
  dirFh: FileHandle,
  opts: RemoveOptions,
  relPrefix: string,
): Promise<void> {
  for (let pass = 0; pass < 3; pass += 1) {
    const names = await withRepair(dirFh, opts, () => readdir(fdPath(dirFh.fd)));
    if (names.length === 0) return;
    for (const name of names) {
      await removeChild(dirFh, name, opts, relPrefix === '' ? name : `${relPrefix}/${name}`);
    }
  }
}

/** Remove one entry of the directory `dirFh` holds, by name, inside that held inode. A symlink is
 *  UNLINKED rather than followed — the link itself is what has to go — and a directory is recursed
 *  into only through a descriptor opened `O_NOFOLLOW`, so an entry swapped for a link mid-walk is
 *  unlinked instead of descended. */
async function removeChild(
  dirFh: FileHandle,
  name: string,
  opts: RemoveOptions,
  rel: string,
): Promise<void> {
  const st = await lstat(at(dirFh.fd, name)).catch((err: unknown) => {
    if (ABSENT.has(errno(err) ?? '')) return null;
    throw err;
  });
  if (st === null) return;

  if (!st.isDirectory()) {
    let unlinked = true;
    await withRepair(dirFh, opts, () => unlink(at(dirFh.fd, name))).catch((err: unknown) => {
      // Raced into a directory since the lstat; EISDIR re-dispatches rather than failing.
      if (errno(err) === 'EISDIR') {
        unlinked = false;
        return removeChild(dirFh, name, opts, rel);
      }
      // Already gone: something else removed it, so THIS call changed nothing.
      if (ABSENT.has(errno(err) ?? '')) {
        unlinked = false;
        return undefined;
      }
      throw err;
    });
    if (unlinked) opts.onRemoved?.(rel);
    return;
  }

  let child: FileHandle;
  try {
    child = await open(at(dirFh.fd, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (err) {
    const code = errno(err);
    if (ABSENT.has(code ?? '')) return;
    // Swapped for a link or a file since the lstat: unlink the name, never follow it.
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      await withRepair(dirFh, opts, () => unlink(at(dirFh.fd, name)));
      opts.onRemoved?.(rel);
      return;
    }
    if (code === 'EACCES' || code === 'EPERM') {
      if (!opts.repairPermissions) throw err;
      const st2 = await dirFh.stat();
      await chmod(fdPath(dirFh.fd), (st2.mode & 0o7777) | 0o700);
      child = await open(at(dirFh.fd, name), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } else {
      throw err;
    }
  }
  try {
    await removeDirContents(child, opts, rel);
  } finally {
    await closeQuietly(child);
  }
  let removed = true;
  await withRepair(dirFh, opts, () => rmdir(at(dirFh.fd, name))).catch((err: unknown) => {
    if (ABSENT.has(errno(err) ?? '')) {
      removed = false;
      return undefined;
    }
    throw err;
  });
  if (removed) opts.onRemoved?.(rel);
}

/** Identity-bound variant for the top-level directory only. Do not pass the expected
 *  identity down to its children: those are removed inside the authorized held inode. */
async function removeExpectedDirectory(
  dir: HeldDir,
  leaf: string,
  anchor: string,
  rel: string,
  opts: RemoveOptions,
): Promise<boolean> {
  const identity = opts.expectedDirectory!;
  let held: FileHandle;
  try {
    held = await open(at(dir.fh.fd, leaf), O_PATH | O_DIRECTORY | O_NOFOLLOW);
  } catch (err) {
    if (errno(err) === 'ENOENT') return false;
    if (errno(err) === 'ELOOP' || errno(err) === 'ENOTDIR') throw new DirectoryIdentityError(rel);
    throw err;
  }
  try {
    const st = await held.stat({ bigint: true });
    if (st.dev !== identity.dev || st.ino !== identity.ino) throw new DirectoryIdentityError(rel);
    await assertHeldAt(held, below(dir.real, leaf), anchor, rel, rel);
    if (opts.recursive) await removeDirContents(held, opts, rel);
    // withRepair may retry rmdir: recheck on every attempt, with no intervening await.
    return await withRepair(dir.fh, opts, async () => {
      const current = await lstat(at(dir.fh.fd, leaf), { bigint: true }).catch((err: unknown) => {
        if (errno(err) === 'ENOENT') return null;
        throw err;
      });
      if (current === null) return false;
      if (!current.isDirectory() || current.dev !== st.dev || current.ino !== st.ino)
        throw new DirectoryIdentityError(rel);
      await rmdir(at(dir.fh.fd, leaf));
      opts.onRemoved?.(rel);
      return true;
    });
  } finally {
    await closeQuietly(held);
  }
}

/**
 * Delete `<anchor>/<rel>`, following nothing. `false` means it was already absent.
 *
 * A MUTATION, so a link on the way to `rel` throws. The leaf itself may be a link — a link is
 * deleted as a link, which is the one correct thing to do with one. What this does NOT do is what
 * `fs.rm({ recursive: true })` does: resolve intermediate components by name, so a directory
 * swapped for a link mid-walk sends the deletion somewhere else entirely. Every child here is
 * looked up inside a descriptor this call holds open.
 *
 * `rel === ''` is refused: the anchor is a trusted directory and deleting it is never what a caller
 * means, so asking for it is a bug rather than a request.
 */
export async function removeNoFollow(
  anchor: string,
  rel: string,
  opts: RemoveOptions = {},
): Promise<boolean> {
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (leaf === undefined) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  let dir: HeldDir;
  try {
    dir = await walkDir(anchor, safe, segs);
  } catch (err) {
    // A missing INTERMEDIATE component means the leaf is absent too, and absence is a value here
    // rather than a failure — the same rule the reads follow. A containment refusal still throws.
    if (!isPathContainmentError(err) && ABSENT.has(errno(err) ?? '')) return false;
    throw err;
  }
  try {
    if (opts.expectedDirectory) return await removeExpectedDirectory(dir, leaf, anchor, safe, opts);
    const st = await lstat(at(dir.fh.fd, leaf)).catch((err: unknown) => {
      if (ABSENT.has(errno(err) ?? '')) return null;
      throw err;
    });
    if (st === null) return false;
    if (st.isDirectory() && !opts.recursive) {
      await withRepair(dir.fh, opts, () => rmdir(at(dir.fh.fd, leaf)));
      opts.onRemoved?.(safe);
      return true;
    }
    await removeChild(dir.fh, leaf, opts, safe);
    return true;
  } finally {
    await closeQuietly(dir.fh);
  }
}

/** Delete the regular file at `rel` only while its bytes pass `accept`, judged on the inode deleted:
 *  it is parked under a private name first, so a write landing at `rel` meanwhile is never taken.
 *  `repairPermissions` is `removeNoFollow`'s, for the directory the park is refused in. */
export async function removeFileIfNoFollow(
  anchor: string,
  rel: string,
  accept: (data: Buffer, mode: number, owner: Owner) => boolean | Promise<boolean>,
  opts: { maxBytes?: number; repairPermissions?: boolean; journal?: JournalFileOperation } = {},
): Promise<'removed' | 'absent' | 'kept'> {
  if (opts.journal) {
    const result = await journalMutation(
      anchor,
      rel,
      opts.journal,
      'remove',
      opts.maxBytes ?? 1024 * 1024,
      async (data, mode, owner) => ((await accept(data, mode, owner)) ? Buffer.alloc(0) : null),
    );
    return result === 'removed' || result === 'absent' ? result : 'kept';
  }
  const result = await settleParked(
    anchor,
    rel,
    async (data, mode, owner) => ((await accept(data, mode, owner)) ? 'remove' : 'keep'),
    opts,
    false,
  );
  return result === 'rewritten' ? 'kept' : result;
}

/** Which file a descriptor holds, kept to tell it later from another file at the same name. Bigints,
 *  since an inode number past 2^53 does not survive a `Number`. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

export async function fileIdentity(fh: FileHandle): Promise<FileIdentity> {
  const { dev, ino } = await fh.stat({ bigint: true });
  return { dev, ino };
}

/** Delete the regular file at `rel` only while it is the file `identity` names. Parked first like
 *  `removeFileIfNoFollow`, but judged on the inode alone: nothing is opened or read, so a file nobody
 *  can read back goes like any other, and a file saved at `rel` meanwhile is kept whatever it holds. */
export async function removeFileIfIdentityNoFollow(
  anchor: string,
  rel: string,
  identity: FileIdentity,
): Promise<'removed' | 'absent' | 'kept'> {
  const result = await settleParked(anchor, rel, async () => 'keep', {}, false, identity);
  return result === 'rewritten' ? 'kept' : result;
}

/** Remove an eligible empty directory with one atomic, nonrecursive rmdir under a verified parent.
 *  A different identity already present is kept. An empty replacement racing after that check is
 *  semantically equivalent; rmdir itself refuses links, files and nonempty directories. No park
 *  name is created, so a crash leaves either the original path or absence, both replayable. */
export async function removeEmptyDirectoryIfNoFollow(
  anchor: string,
  rel: string,
  identity: FileIdentity,
): Promise<'removed' | 'absent' | 'kept'> {
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (leaf === undefined) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  let dir: HeldDir;
  try {
    dir = await walkDir(anchor, safe, segs);
  } catch (err) {
    if (!isPathContainmentError(err) && ABSENT.has(errno(err) ?? '')) return 'absent';
    throw err;
  }
  try {
    const st = await lstat(at(dir.fh.fd, leaf), { bigint: true }).catch((err: unknown) => {
      if (ABSENT.has(errno(err) ?? '')) return null;
      throw err;
    });
    if (st === null) return 'absent';
    if (!st.isDirectory() || st.dev !== identity.dev || st.ino !== identity.ino) return 'kept';
    await assertHeldAt(dir.fh, dir.real, anchor, safe, segs.join('/'));
    try {
      await rmdir(at(dir.fh.fd, leaf));
      return 'removed';
    } catch (err) {
      if (errno(err) === 'ENOENT') return 'absent';
      if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'ELOOP'].includes(errno(err) ?? '')) return 'kept';
      throw err;
    }
  } finally {
    await closeQuietly(dir.fh);
  }
}

/** Replace the regular file's bytes with what `edit` returns (null keeps them), on its own inode and
 *  judged on the bytes it replaces: parked like `removeFileIfNoFollow`, so a save meanwhile is kept. */
export async function rewriteFileIfNoFollow(
  anchor: string,
  rel: string,
  edit: (data: Buffer, mode: number, owner: Owner) => Buffer | null | Promise<Buffer | null>,
  opts: { maxBytes?: number; journal?: JournalFileOperation } = {},
): Promise<'rewritten' | 'absent' | 'kept'> {
  if (opts.journal) {
    const result = await journalMutation(
      anchor,
      rel,
      opts.journal,
      'rewrite',
      opts.maxBytes ?? 1024 * 1024,
      edit,
    );
    return result === 'rewritten' || result === 'absent' ? result : 'kept';
  }
  const result = await settleParked(
    anchor,
    rel,
    async (data, mode, owner) => (await edit(data, mode, owner)) ?? 'keep',
    opts,
    true,
  );
  return result === 'removed' ? 'kept' : result;
}

export interface JournalIdentity {
  dev: string;
  ino: string;
}
export interface JournalPrepared {
  rel: string;
  identity: JournalIdentity;
  uid: number;
  images: { before: JournalIdentity | null; after: JournalIdentity | null }[];
}
export interface JournalFileOperation {
  prepared: JournalPrepared;
  index: number;
  direction: 'forward' | 'undo';
}
export interface JournalArtifact {
  metadata?: { uid: number; gid: number; mode: number };
  kind: 'absent' | 'file' | 'other';
  data?: Buffer;
  truncated?: boolean;
  identity?: JournalIdentity;
}
export interface JournalArtifacts {
  before: JournalArtifact;
  after: JournalArtifact;
  forward: JournalArtifact;
  undo: JournalArtifact;
}
const journalIdentity = (id: FileIdentity): JournalIdentity => ({
  dev: String(id.dev),
  ino: String(id.ino),
});
const sameJournalIdentity = (
  a: JournalIdentity | undefined | null,
  b: JournalIdentity | undefined | null,
): boolean => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

export class JournalStagingParentError extends Error {
  readonly kind: EntryKind;
  readonly uid: number;
  readonly mode: number;
  readonly identity: JournalIdentity;

  constructor(
    readonly rel: string,
    stats: BigIntStats,
    readonly created = false,
  ) {
    super('journal staging parent is not private-worker controlled');
    this.name = 'JournalStagingParentError';
    this.kind = describe(stats).kind;
    this.uid = Number(stats.uid);
    this.mode = Number(stats.mode & 0o777n);
    this.identity = journalIdentity(stats);
  }
}

/**
 * Open the journal parent itself. O_PATH without O_DIRECTORY identifies even a dangling link
 * without following it. A repair needs an exclusive new directory for the retained entry.
 */
async function journalParent(
  outer: HeldDir,
  name: string,
  anchor: string,
  parent: string,
  exclusive: boolean,
): Promise<FileHandle> {
  const path = at(outer.fh.fd, name);
  let made = false;
  try {
    await mkdir(path, 0o755);
    made = true;
  } catch (err) {
    if (exclusive || errno(err) !== 'EEXIST') throw err;
  }
  const dir = await open(path, O_PATH | O_NOFOLLOW);
  try {
    await assertHeldAt(dir, below(outer.real, name), anchor, parent, parent);
    let st = await dir.stat({ bigint: true });
    if (made && st.isDirectory() && Number(st.uid) === process.getuid?.()) {
      // A mount can accept chmod without applying it. Verify the mode before committing an intent.
      await chmod(fdPath(dir.fd), 0o755);
      st = await dir.stat({ bigint: true });
    }
    if (
      !st.isDirectory() ||
      Number(st.uid) !== process.getuid?.() ||
      (st.mode & 0o777n) !== 0o755n
    ) {
      // Repeated sweeps must not accumulate a fresh refused folder on a mount that forces ownership.
      // The held identity protects a replacement and rmdir leaves any new contents intact.
      if (made && st.isDirectory())
        await removeEmptyDirectoryIfNoFollow(fdPath(outer.fh.fd), name, st);
      throw new JournalStagingParentError(parent, st, made);
    }
    return dir;
  } catch (err) {
    await closeQuietly(dir);
    throw err;
  }
}

/**
 * The replacement's ignore file must already protect the refused entry when we move it.
 * A failed publication leaves both together under the temporary name for inspection.
 */
export async function moveJournalParentAsideNoFollow(
  anchor: string,
  refused: JournalStagingParentError,
  aside: string,
  onCleanupError?: (error: unknown) => void,
): Promise<void> {
  const rel = toSafeRel(refused.rel);
  const segs = segments(rel);
  const leaf = segs.pop();
  const dest = segments(toSafeRel(aside));
  const target = dest.pop();
  if (!leaf || !target?.startsWith('untrusted-') || dest.join('/') !== rel)
    throw new PathContainmentError('invalid-path', anchor, rel, aside);
  const outer = await walkDir(anchor, rel, segs);
  try {
    const from = at(outer.fh.fd, leaf);
    const check = async (path: string) => {
      const st = await lstat(path, { bigint: true });
      if (
        !sameJournalIdentity(journalIdentity(st), refused.identity) ||
        Number(st.uid) !== refused.uid ||
        Number(st.mode & 0o777n) !== refused.mode ||
        describe(st).kind !== refused.kind
      )
        throw new PathContainmentError('unverifiable', anchor, rel, rel);
    };
    await check(from);
    const tmp = `${leaf}.haive-tmp-${randomUUID()}`;
    const fresh = await journalParent(outer, tmp, anchor, [...segs, tmp].join('/'), true);
    const real = below(outer.real, tmp);
    const held = fdPath(fresh.fd);
    let ignore: FileHandle | undefined;
    let moved = false;
    try {
      // Keep the exclusive create open so a replacement cannot reuse the ignore file's inode.
      ignore = await createExclusive(held, '.gitignore', { fileMode: 0o644 });
      await writeAll(ignore, JOURNAL_IGNORE);
      await verifyJournalIgnore(held);
      const to = at(fresh.fd, target);
      await assertHeldAt(fresh, real, anchor, rel, tmp);
      // The project-state lock excludes other workers. Recheck immediately before the name-based
      // syscall and verify the result before permitting a retry if an outside writer intervened.
      await check(from);
      await rename(from, to);
      moved = true;
      await check(to);
      await assertHeldAt(fresh, real, anchor, rel, tmp);
      await renameNoFollow(fdPath(outer.fh.fd), tmp, leaf, { noReplace: true });
      await assertHeldAt(fresh, below(outer.real, leaf), anchor, rel, rel);
    } catch (err) {
      // After the move the ignore file must stay with the retained entry even if publication fails.
      if (!moved) {
        try {
          await assertHeldAt(fresh, real, anchor, rel, tmp);
          if (ignore)
            await removeFileIfIdentityNoFollow(held, '.gitignore', await fileIdentity(ignore));
          await removeEmptyDirectoryIfNoFollow(fdPath(outer.fh.fd), tmp, await fileIdentity(fresh));
        } catch (cleanupError) {
          try {
            onCleanupError?.(cleanupError);
          } catch {
            // Even a failed diagnostic must leave the original move error intact.
          }
        }
      }
      throw err;
    } finally {
      if (ignore) await closeQuietly(ignore);
      await closeQuietly(fresh);
    }
  } finally {
    await closeQuietly(outer.fh);
  }
}

/** Only creation needs a trusted parent. Replay pins the recorded capability itself. */
async function createJournalDirectory(anchor: string, safe: string): Promise<HeldDir> {
  const segs = segments(safe);
  const leaf = segs.pop();
  const parent = segs.join('/');
  const name = segs.pop();
  if (!leaf || !name) throw new PathContainmentError('invalid-path', anchor, safe, safe);
  const outer = await walkDir(anchor, safe, segs, {});
  try {
    const dir = await journalParent(outer, name, anchor, parent, false);
    try {
      await ensureJournalIgnore(fdPath(dir.fd));
      await mkdir(at(dir.fd, leaf), 0o700);
      const cap = await walkDir(fdPath(dir.fd), leaf, [leaf]);
      try {
        await assertHeldAt(cap.fh, below(below(outer.real, name), leaf), anchor, safe, safe);
        await chmod(fdPath(cap.fh.fd), 0o700);
        return cap;
      } catch (err) {
        await closeQuietly(cap.fh);
        throw err;
      }
    } finally {
      await closeQuietly(dir);
    }
  } finally {
    await closeQuietly(outer.fh);
  }
}

const JOURNAL_IGNORE = Buffer.from('*\n');

async function ensureJournalIgnore(anchor: string): Promise<void> {
  try {
    await writeFileNoFollow(anchor, '.gitignore', JOURNAL_IGNORE, {
      mode: 'create-exclusive',
      fileMode: 0o644,
    });
  } catch (err) {
    if (errno(err) !== 'EEXIST') throw err;
  }
  await verifyJournalIgnore(anchor);
}

async function verifyJournalIgnore(anchor: string): Promise<void> {
  const ignored = await readFileNoFollow(anchor, '.gitignore', { strict: true, maxBytes: 16 });
  if (!ignored || ignored.truncated || !ignored.data.equals(JOURNAL_IGNORE))
    throw new Error('journal staging ignore file changed');
}

/** Private images are complete before the database intent commits. Interrupted preparation leaves
 *  only an unreferenced private directory outside the public record; no public bytes were touched. */
export async function prepareJournalFilesNoFollow(
  anchor: string,
  rel: string,
  changes: readonly {
    before: string | null;
    after: string | null;
    metadata: { uid: number; gid: number; mode: number } | null;
  }[],
  maxBytes: number,
): Promise<JournalPrepared> {
  const safe = toSafeRel(rel);
  const dir = await createJournalDirectory(anchor, safe);
  const held = dir.fh;
  try {
    const st = await held.stat();
    const prepared: JournalPrepared = {
      rel: safe,
      identity: journalIdentity(await fileIdentity(held)),
      uid: st.uid,
      images: [],
    };
    for (const [index, change] of changes.entries()) {
      const image: JournalPrepared['images'][number] = { before: null, after: null };
      for (const side of ['before', 'after'] as const) {
        const text = change[side];
        if (text === null) continue;
        if (Buffer.byteLength(text) > maxBytes)
          throw new RangeError('journal image exceeds its byte limit');
        const name = `${index}.${side}`;
        await writeFileNoFollow(fdPath(held.fd), name, text, {
          mode: 'create-exclusive',
          fileMode: change.metadata?.mode ?? 0o644,
          ...(change.metadata
            ? { owner: { uid: change.metadata.uid, gid: change.metadata.gid } }
            : {}),
        });
        const file = await openFileNoFollow(fdPath(held.fd), name, 'read', { strict: true });
        if (!file) throw new Error('prepared journal image disappeared');
        try {
          image[side] = journalIdentity(await fileIdentity(file));
        } finally {
          await closeQuietly(file);
        }
      }
      prepared.images.push(image);
    }
    await assertHeldAt(held, dir.real, anchor, safe, safe);
    return prepared;
  } finally {
    await closeQuietly(held);
  }
}
async function openJournalDirectory(anchor: string, prepared: JournalPrepared): Promise<HeldDir> {
  const safe = toSafeRel(prepared.rel);
  const dir = await walkDir(anchor, safe, segments(safe));
  try {
    const st = await dir.fh.stat();
    if (
      !sameJournalIdentity(journalIdentity(await fileIdentity(dir.fh)), prepared.identity) ||
      st.uid !== prepared.uid ||
      st.uid !== process.getuid?.() ||
      (st.mode & 0o777) !== 0o700
    )
      throw new PathContainmentError('unverifiable', anchor, safe, safe);
    return dir;
  } catch (err) {
    await closeQuietly(dir.fh);
    throw err;
  }
}
async function journalArtifact(
  dir: HeldDir,
  name: string,
  anchor: string,
  rel: string,
  maxBytes: number,
): Promise<JournalArtifact> {
  const st = await lstat(at(dir.fh.fd, name)).catch((err: unknown) => {
    if (ABSENT.has(errno(err) ?? '')) return null;
    throw err;
  });
  if (!st) return { kind: 'absent' };
  if (!st.isFile()) return { kind: 'other' };
  const file = await open(at(dir.fh.fd, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY);
  try {
    await assertHeldAt(file, below(dir.real, name), anchor, rel, name);
    const actual = await file.stat();
    if (!actual.isFile()) return { kind: 'other' };
    const metadata = { uid: actual.uid, gid: actual.gid, mode: actual.mode & 0o7777 };
    const size = actual.size;
    const identity = journalIdentity(await fileIdentity(file));
    if (size > maxBytes) return { kind: 'file', truncated: true, identity, metadata };
    const data = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const read = await file.read(data, offset, size - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    return { kind: 'file', data: data.subarray(0, offset), truncated: false, identity, metadata };
  } finally {
    await closeQuietly(file);
  }
}
/** Inspect only the bounded, recorded namespace; unknown entries are never treated as owned. */
export async function inspectJournalFilesNoFollow(
  anchor: string,
  prepared: JournalPrepared,
  maxBytes: number,
  expectedBytes?: readonly number[],
): Promise<JournalArtifacts[]> {
  if (
    expectedBytes &&
    (expectedBytes.length !== prepared.images.length ||
      expectedBytes.some((size) => !Number.isSafeInteger(size) || size < 0 || size > maxBytes))
  )
    throw new RangeError('journal inspection lengths are invalid');
  const dir = await openJournalDirectory(anchor, prepared);
  try {
    const allowed = new Set<string>();
    for (let i = 0; i < prepared.images.length; i++)
      for (const suffix of ['before', 'after', 'forward', 'undo']) allowed.add(`${i}.${suffix}`);
    const listing = await opendir(fdPath(dir.fh.fd), { bufferSize: 32 });
    let entries = 0;
    for await (const entry of listing)
      if (++entries > allowed.size || !allowed.has(entry.name))
        throw new Error('journal private directory contains an unknown entry');
    const out: JournalArtifacts[] = [];
    for (let i = 0; i < prepared.images.length; i++) {
      // Published images are hard links: an editor can grow all of them. Bound every
      // allocation by that path's recorded sides, not N times the ordinary per-file cap.
      const limit = expectedBytes?.[i] ?? maxBytes;
      out.push({
        before: await journalArtifact(dir, `${i}.before`, anchor, prepared.rel, limit),
        after: await journalArtifact(dir, `${i}.after`, anchor, prepared.rel, limit),
        forward: await journalArtifact(dir, `${i}.forward`, anchor, prepared.rel, limit),
        undo: await journalArtifact(dir, `${i}.undo`, anchor, prepared.rel, limit),
      });
    }
    return out;
  } finally {
    await closeQuietly(dir.fh);
  }
}
async function restoreJournalEntry(
  cap: HeldDir,
  slot: string,
  publicDir: HeldDir,
  leaf: string,
): Promise<void> {
  const st = await lstat(at(cap.fh.fd, slot));
  if (st.isDirectory()) {
    await mkdir(at(publicDir.fh.fd, leaf), 0o700);
    try {
      await rename(at(cap.fh.fd, slot), at(publicDir.fh.fd, leaf));
    } catch (err) {
      await rmdir(at(publicDir.fh.fd, leaf)).catch(() => undefined);
      throw err;
    }
  } else {
    await link(at(cap.fh.fd, slot), at(publicDir.fh.fd, leaf));
    await unlink(at(cap.fh.fd, slot));
  }
}
/** Restore an entry this operation parked, never replacing a new public entry. */
export async function restoreJournalFileNoFollow(
  anchor: string,
  rel: string,
  operation: JournalFileOperation,
): Promise<void> {
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (!leaf) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  const cap = await openJournalDirectory(anchor, operation.prepared);
  try {
    const dir = await walkDir(anchor, safe, segs, {});
    try {
      await restoreJournalEntry(cap, `${operation.index}.${operation.direction}`, dir, leaf);
    } finally {
      await closeQuietly(dir.fh);
    }
  } finally {
    await closeQuietly(cap.fh);
  }
}
async function journalMutation(
  anchor: string,
  rel: string,
  operation: JournalFileOperation,
  mode: 'create' | 'rewrite' | 'remove',
  maxBytes: number,
  decide: (data: Buffer, mode: number, owner: Owner) => Promise<Buffer | null> | Buffer | null,
  creation?: Buffer,
): Promise<'created' | 'rewritten' | 'removed' | 'absent' | 'kept'> {
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (!leaf) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  const cap = await openJournalDirectory(anchor, operation.prepared);
  const slot = `${operation.index}.${operation.direction}`;
  let dir: HeldDir | undefined;
  let parked = false;
  const restore = async (earlier?: unknown) => {
    parked = false;
    try {
      await restoreJournalEntry(cap, slot, dir!, leaf);
    } catch (err) {
      throw new ParkedFileError(safe, `${operation.prepared.rel}/${slot}`, errno(err), {
        cause:
          earlier === undefined
            ? err
            : new AggregateError([earlier, err], 'journal mutation and restoration both failed'),
      });
    }
  };
  try {
    try {
      dir = await walkDir(anchor, safe, segs, mode === 'create' ? {} : undefined);
    } catch (err) {
      if (mode !== 'create' && !isPathContainmentError(err) && ABSENT.has(errno(err) ?? '')) {
        await assertHeldAt(
          cap.fh,
          cap.real,
          anchor,
          operation.prepared.rel,
          operation.prepared.rel,
        );
        return 'absent';
      }
      throw err;
    }
    const capDev = (await cap.fh.stat({ bigint: true })).dev;
    if ((await dir.fh.stat({ bigint: true })).dev !== capDev)
      throw new Error('journal publication requires the same filesystem');
    let replacement = creation;
    let replacedMetadata: JournalArtifact['metadata'];
    if (mode !== 'create') {
      const existing = await lstat(at(dir.fh.fd, leaf)).catch((err: unknown) => {
        if (ABSENT.has(errno(err) ?? '')) return null;
        throw err;
      });
      if (!existing) return 'absent';
      if (!existing.isFile()) return 'kept';
      const priorPark = await journalArtifact(cap, slot, anchor, operation.prepared.rel, maxBytes);
      if (priorPark.kind !== 'absent') {
        if (priorPark.kind !== 'file' || priorPark.truncated || !priorPark.data) return 'kept';
        const priorMetadata = await lstat(at(cap.fh.fd, slot));
        if (
          (await decide(priorPark.data, priorMetadata.mode, {
            uid: priorMetadata.uid,
            gid: priorMetadata.gid,
          })) === null
        )
          return 'kept';
        // A crash during exclusive restoration can leave both hard links. This bounded,
        // recognized private copy is redundant; clear its stable slot before retrying the CAS.
        await unlink(at(cap.fh.fd, slot));
      }
      await assertHeldAt(cap.fh, cap.real, anchor, operation.prepared.rel, operation.prepared.rel);
      await assertHeldAt(dir.fh, dir.real, anchor, safe, segs.join('/'));
      try {
        await rename(at(dir.fh.fd, leaf), at(cap.fh.fd, slot));
      } catch (err) {
        if (!isPathContainmentError(err) && ABSENT.has(errno(err) ?? '')) {
          // Match ordinary CAS absence, without mistaking a lost private destination for it.
          await assertHeldAt(
            cap.fh,
            cap.real,
            anchor,
            operation.prepared.rel,
            operation.prepared.rel,
          );
          return 'absent';
        }
        throw err;
      }
      parked = true;
      const now = await journalArtifact(cap, slot, anchor, operation.prepared.rel, maxBytes);
      if (now.kind !== 'file' || now.truncated || !now.data) {
        await restore();
        return 'kept';
      }
      const metadata = await lstat(at(cap.fh.fd, slot));
      replacedMetadata = { uid: metadata.uid, gid: metadata.gid, mode: metadata.mode & 0o7777 };
      const chosen = await decide(now.data, metadata.mode, {
        uid: metadata.uid,
        gid: metadata.gid,
      });
      if (chosen === null) {
        await restore();
        return 'kept';
      }
      if (mode === 'remove') {
        parked = false;
        return 'removed';
      }
      replacement = chosen;
    }
    if (!replacement || replacement.length > maxBytes)
      throw new RangeError('journal publication exceeds its byte limit');
    const side = operation.direction === 'forward' ? 'after' : 'before';
    const image = await journalArtifact(
      cap,
      `${operation.index}.${side}`,
      anchor,
      operation.prepared.rel,
      maxBytes,
    );
    if (
      image.kind !== 'file' ||
      image.truncated ||
      !image.data?.equals(replacement) ||
      !sameJournalIdentity(image.identity, operation.prepared.images[operation.index]?.[side])
    )
      throw new Error('journal publication image changed');
    const sameMetadata = (actual: JournalArtifact['metadata']) =>
      !!actual &&
      !!image.metadata &&
      actual.uid === image.metadata.uid &&
      actual.gid === image.metadata.gid &&
      actual.mode === image.metadata.mode;
    // Prepared images must not revert a chmod/chown performed after preparation. A rewrite
    // restores the actual parked inode on refusal, preserving its current metadata.
    if (replacedMetadata && !sameMetadata(replacedMetadata)) {
      await restore();
      return 'kept';
    }
    if (mode === 'create' && operation.direction === 'undo') {
      for (const direction of ['forward', 'undo']) {
        const source = await journalArtifact(
          cap,
          `${operation.index}.${direction}`,
          anchor,
          operation.prepared.rel,
          maxBytes,
        );
        if (source.kind !== 'absent' && !sameMetadata(source.metadata))
          throw new Error('journal restoration metadata changed');
      }
    }
    await assertHeldAt(cap.fh, cap.real, anchor, operation.prepared.rel, operation.prepared.rel);
    await assertHeldAt(dir.fh, dir.real, anchor, safe, segs.join('/'));
    await link(at(cap.fh.fd, `${operation.index}.${side}`), at(dir.fh.fd, leaf));
    parked = false;
    // Retain private images and parks. There is no partial public fill, unlink-after-link gap or
    // post-commit garbage deletion that could discard a concurrent writer's bytes.
    return mode === 'create' ? 'created' : 'rewritten';
  } catch (err) {
    if (parked && dir) await restore(err);
    throw err;
  } finally {
    if (dir) await closeQuietly(dir.fh);
    await closeQuietly(cap.fh);
  }
}

type ParkedVerdict = 'remove' | 'keep' | Buffer;

/** At most this many bytes of the leaf name the park name, so any leaf a filesystem accepts parks
 *  under NAME_MAX (255) beside the pid and uuid; a shorter leaf parks under its whole name. */
const PARK_LEAF_MAX_BYTES = 100;

const ALIAS_PARK_NAME =
  /^\.(.+)\.haive-alias-park-([1-9][0-9]*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const PARK_NAME =
  /^\.(.+)\.haive-park-([1-9][0-9]*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

// The longest park callback is plan/mirror's gitOperationInProgress: six sequential
// rev-parse calls, each bounded at 10 minutes (worker/repo/git-exec.ts). A day is
// 24 times that full window. Rename refreshes ctime, even for years-old file bytes.
const STALE_PARK_MS = 24 * 60 * 60 * 1000;
const SWEEP_MAX_PARKS = 32;
let parkRecoveryOnWrites = false;
// Bounded like sweepCursors: a sandboxed agent can plant any number of park names, so the
// oldest entry is dropped and may warn again rather than the set growing for the process lifetime.
const WARNED_PARKS_MAX = 1024;
const warnedParks = new Set<string>();

/** Worker startup opts into recovery on atomic writes. Other processes (especially
 *  the api) leave this disabled; reads never run recovery, even in the worker. */
export function setParkRecoveryOnWrites(enabled: boolean): void {
  parkRecoveryOnWrites = enabled;
}

/** Read a bounded, link-refused original name for a truncated park. The companion is data from
 *  the writable tree: it may name exactly one leaf whose prefix matches this park, never a path. */
async function originalParkLeaf(
  dir: HeldDir,
  parked: string,
  prefix: string,
  anchor: string,
  rel: string,
): Promise<string> {
  const name = `${parked}.name`;
  const fh = await open(at(dir.fh.fd, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > 255)
      throw Object.assign(new Error('invalid park recovery name'), { code: 'EALIASRECOVERYNAME' });
    await assertHeldAt(fh, below(dir.real, name), anchor, rel, name);
    const buf = Buffer.alloc(256);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const bytes = buf.subarray(0, bytesRead);
    const leaf = decodeUtf8Strict(bytes);
    if (
      !leaf ||
      bytesRead > 255 ||
      leaf.includes('/') ||
      leaf === '.' ||
      leaf === '..' ||
      leaf.includes('\0') ||
      parkLeaf(leaf) !== prefix
    ) {
      throw Object.assign(new Error('invalid park recovery name'), { code: 'EALIASRECOVERYNAME' });
    }
    return leaf;
  } finally {
    await closeQuietly(fh);
  }
}

/** One candidate from the bounded write-path stream. Old long names without a
 *  recovery record cannot be reconstructed: keep and warn once per process. */
async function recoverStalePark(
  dir: HeldDir,
  anchor: string,
  rel: string,
  parked: string,
  directoryKey: string,
  quiet = false,
): Promise<void> {
  const nameOnly = parked.endsWith('.name');
  const match = PARK_NAME.exec(nameOnly ? parked.slice(0, -5) : parked);
  if (!match) return;
  const warn = (message: string, err?: unknown) => {
    if (quiet) return;
    const key = JSON.stringify([directoryKey, parked]);
    if (warnedParks.has(key)) return;
    warnedParks.add(key);
    if (warnedParks.size > WARNED_PARKS_MAX) {
      warnedParks.delete(warnedParks.values().next().value as string);
    }
    logger.warn({ err, anchor, rel, parked }, message);
  };
  let held: FileHandle | null = null;
  try {
    held = await open(at(dir.fh.fd, parked), O_PATH | O_NOFOLLOW);
    const st = await held.stat();
    if (Date.now() - st.ctimeMs <= STALE_PARK_MS) return;
    if (!st.isFile()) {
      warn('park recovery refused a non-file');
      return;
    }
    await assertHeldAt(dir.fh, dir.real, anchor, rel, rel);
    await assertHeldAt(held, below(dir.real, parked), anchor, rel, parked);
    if (nameOnly) {
      // A death before rename leaves only the name record; never remove one while
      // its park exists, whatever the age of the record itself.
      const source = await lstat(at(dir.fh.fd, parked.slice(0, -5))).catch((err: unknown) => {
        if (errno(err) === 'ENOENT') return null;
        throw err;
      });
      if (source === null) await unlink(at(dir.fh.fd, parked));
      return;
    }
    let leaf = match[1]!;
    if (leaf === '.' || leaf === '..') {
      warn('park recovery cannot reconstruct original name');
      return;
    }
    // A UTF-8 cut can shorten the 100-byte prefix by up to three bytes.
    if (Buffer.byteLength(leaf) >= PARK_LEAF_MAX_BYTES - 3) {
      try {
        leaf = await originalParkLeaf(dir, parked, leaf, anchor, rel);
      } catch (err) {
        if (quiet && !worktreeAliasSkipKind(err)) throw err;
        warn('park recovery cannot reconstruct original name', err);
        return;
      }
    }
    await assertHeldAt(dir.fh, dir.real, anchor, rel, rel);
    await assertHeldAt(held, below(dir.real, parked), anchor, rel, parked);
    if (Date.now() - (await held.stat()).ctimeMs <= STALE_PARK_MS) return;
    await restoreNoReplace(dir, parked, leaf);
    await unlink(at(dir.fh.fd, `${parked}.name`)).catch((err: unknown) => {
      if (errno(err) !== 'ENOENT') throw err;
    });
  } catch (err) {
    if (quiet && !worktreeAliasSkipKind(err) && errno(err) !== 'EEXIST') throw err;
    if (errno(err) !== 'ENOENT') warn('park recovery kept the parked file', err);
  } finally {
    if (held !== null) await closeQuietly(held);
  }
}

function parkLeaf(leaf: string): string {
  const bytes = Buffer.from(leaf, 'utf8');
  if (bytes.length <= PARK_LEAF_MAX_BYTES) return leaf;
  let end = PARK_LEAF_MAX_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

async function settleParked(
  anchor: string,
  rel: string,
  decide: (data: Buffer, mode: number, owner: Owner) => Promise<ParkedVerdict>,
  opts: { maxBytes?: number; repairPermissions?: boolean },
  writable: boolean,
  identity?: FileIdentity,
): Promise<'removed' | 'rewritten' | 'absent' | 'kept'> {
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (leaf === undefined) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  let dir: HeldDir;
  try {
    dir = await walkDir(anchor, safe, segs);
  } catch (err) {
    if (!isPathContainmentError(err) && ABSENT.has(errno(err) ?? '')) return 'absent';
    throw err;
  }
  let nameRecord: string | null = null;
  let parkedRemains = false;
  try {
    const st = await lstat(at(dir.fh.fd, leaf)).catch((err: unknown) => {
      if (ABSENT.has(errno(err) ?? '')) return null;
      throw err;
    });
    if (st === null) return 'absent';
    if (!st.isFile()) return 'kept';

    const parked = `.${parkLeaf(leaf)}.haive-park-${process.pid}-${randomUUID()}`;
    if (Buffer.byteLength(leaf) >= PARK_LEAF_MAX_BYTES - 3) {
      const fh = await withRepair(dir.fh, { repairPermissions: opts.repairPermissions }, () =>
        open(at(dir.fh.fd, `${parked}.name`), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600),
      );
      nameRecord = `${parked}.name`;
      try {
        await fh.writeFile(leaf, 'utf8');
        await fh.sync();
      } finally {
        await closeQuietly(fh);
      }
    }
    try {
      await withRepair(dir.fh, { repairPermissions: opts.repairPermissions }, () =>
        rename(at(dir.fh.fd, leaf), at(dir.fh.fd, parked)),
      );
      parkedRemains = true;
    } catch (err) {
      if (ABSENT.has(errno(err) ?? '')) return 'absent';
      throw err;
    }
    // `earlier` is what broke before the put-back, so the error that names where the file is parked
    // still says why it was being put back.
    const putBack = async (earlier?: { error: unknown }): Promise<void> => {
      try {
        await restoreNoReplace(dir, parked, leaf);
        parkedRemains = false;
      } catch (err) {
        throw new ParkedFileError(safe, [...segs, parked].join('/'), errno(err), {
          cause:
            earlier === undefined
              ? err
              : new AggregateError(
                  [earlier.error, err],
                  `${earlier.error}; putting the file back failed too: ${err}`,
                ),
        });
      }
    };

    let verdict: 'remove' | 'keep' | 'rewritten';
    try {
      verdict =
        identity === undefined
          ? await judgeParked(dir, parked, decide, opts.maxBytes, writable, anchor, safe)
          : await judgeIdentity(dir, parked, identity);
    } catch (err) {
      await putBack({ error: err });
      throw err;
    }
    if (verdict !== 'remove') {
      await putBack();
      return verdict === 'keep' ? 'kept' : 'rewritten';
    }
    try {
      await unlink(at(dir.fh.fd, parked));
      parkedRemains = false;
    } catch (err) {
      await putBack({ error: err });
      throw err;
    }
    return 'removed';
  } finally {
    if (nameRecord !== null && !parkedRemains) {
      await unlink(at(dir.fh.fd, nameRecord)).catch((err: unknown) => {
        if (errno(err) !== 'ENOENT')
          logger.warn({ err, anchor, rel, nameRecord }, 'park recovery name cleanup failed');
      });
    }
    await closeQuietly(dir.fh);
  }
}

/** Move `from` back to `to` without replacing whatever holds `to` now. A directory cannot be
 *  hard-linked, so its name is claimed with an empty directory it then replaces. */
async function restoreNoReplace(dir: HeldDir, from: string, to: string): Promise<void> {
  if ((await lstat(at(dir.fh.fd, from))).isDirectory()) {
    await mkdir(at(dir.fh.fd, to), 0o700);
    try {
      await rename(at(dir.fh.fd, from), at(dir.fh.fd, to));
    } catch (err) {
      await rmdir(at(dir.fh.fd, to)).catch(() => undefined);
      throw err;
    }
    return;
  }
  await link(at(dir.fh.fd, from), at(dir.fh.fd, to));
  await unlink(at(dir.fh.fd, from));
}

/** What `decide` made of the parked entry, which is kept unread unless it is a regular file within
 *  `maxBytes`; a returned buffer replaces its bytes through the descriptor that read them. */
async function judgeParked(
  dir: HeldDir,
  parked: string,
  decide: (data: Buffer, mode: number, owner: Owner) => Promise<ParkedVerdict>,
  maxBytes: number | undefined,
  writable: boolean,
  anchor: string,
  safe: string,
): Promise<'remove' | 'keep' | 'rewritten'> {
  let fh: FileHandle;
  try {
    const mode = writable ? O_RDWR : O_RDONLY;
    fh = await open(at(dir.fh.fd, parked), mode | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY);
  } catch (err) {
    // Swapped for a link or a directory between the lstat and the rename.
    if (errno(err) === 'ELOOP' || errno(err) === 'EISDIR') return 'keep';
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > (maxBytes ?? Number.POSITIVE_INFINITY)) return 'keep';
    await assertHeldAt(fh, below(dir.real, parked), anchor, safe, safe);
    const buf = Buffer.allocUnsafe(st.size);
    let filled = 0;
    while (filled < st.size) {
      const { bytesRead } = await fh.read(buf, filled, st.size - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const original = buf.subarray(0, filled);
    const verdict = await decide(original, st.mode, { uid: st.uid, gid: st.gid });
    if (!Buffer.isBuffer(verdict)) return verdict;
    await replaceHeldBytes(fh, verdict, original);
    return 'rewritten';
  } finally {
    await closeQuietly(fh);
  }
}

/** Whether the parked entry is the file `identity` names, from its `lstat` alone. */
async function judgeIdentity(
  dir: HeldDir,
  parked: string,
  identity: FileIdentity,
): Promise<'remove' | 'keep'> {
  const st = await lstat(at(dir.fh.fd, parked), { bigint: true });
  const same = st.dev === identity.dev && st.ino === identity.ino;
  return same ? 'remove' : 'keep';
}

export interface RenameOptions extends EnsureDirOptions {
  /** Anchor for the destination; defaults to the source's. */
  toAnchor?: string;
  /** Refuse an existing destination instead of replacing it. Node exposes no `RENAME_NOREPLACE`, so
   *  the name is CLAIMED first — `link` for a non-directory, `mkdir` for a directory — both of which
   *  answer EEXIST for any existing entry, a dangling link included. */
  noReplace?: boolean;
  /** Check the source again under its held parent. With noReplace, link also refuses a
   *  directory swapped in after this check. */
  regularFileOnly?: boolean;
  /** Create the destination's missing parents, refusing a link in the chain rather than following it. */
  createParents?: boolean;
}

/**
 * Move `<anchor>/<fromRel>` to `<toAnchor ?? anchor>/<toRel>`, following nothing.
 *
 * `rename(2)` never follows the last component of either side, so the containment that matters here
 * is the PATH to each: both are walked one held descriptor at a time and both parents are verified.
 * A link at either leaf is refused rather than moved, because a caller moving `a` to `b` means the
 * files, and silently relocating a link is a different operation.
 *
 * EXDEV propagates: a caller staging across a filesystem boundary has to stage on the destination's
 * filesystem, which is a real constraint rather than something to paper over with a copy.
 */
export async function renameNoFollow(
  anchor: string,
  fromRel: string,
  toRel: string,
  opts: RenameOptions = {},
): Promise<void> {
  const safeFrom = toSafeRel(fromRel);
  const safeTo = toSafeRel(toRel);
  const toAnchor = opts.toAnchor ?? anchor;
  const fromSegs = segments(safeFrom);
  const fromLeaf = fromSegs.pop();
  const toSegs = segments(safeTo);
  const toLeaf = toSegs.pop();
  if (fromLeaf === undefined) {
    throw new PathContainmentError('invalid-path', anchor, fromRel, fromRel);
  }
  if (toLeaf === undefined) throw new PathContainmentError('invalid-path', toAnchor, toRel, toRel);

  const fromDir = await walkDir(anchor, safeFrom, fromSegs);
  try {
    const src = await lstat(at(fromDir.fh.fd, fromLeaf));
    if (src.isSymbolicLink()) {
      throw new PathContainmentError('link', anchor, fromRel, safeFrom);
    }
    if (opts.regularFileOnly && !src.isFile()) {
      throw new PathContainmentError('not-regular-file', anchor, fromRel, safeFrom);
    }
    const toDir = await walkDir(
      toAnchor,
      safeTo,
      toSegs,
      opts.createParents ? { mode: opts.mode, owner: opts.owner } : undefined,
    );
    try {
      if (opts.noReplace) {
        // Claim the name first so the refusal is race-free. `link` fails EEXIST on any existing
        // destination including a dangling link, which an `lstat` check would read as free.
        if (src.isDirectory()) {
          await mkdir(at(toDir.fh.fd, toLeaf), 0o700);
          try {
            await rename(at(fromDir.fh.fd, fromLeaf), at(toDir.fh.fd, toLeaf));
          } catch (err) {
            // The claim is this call's own empty directory, and leaving it would take the name for
            // good. Non-recursive, so anything written into it since is left where it is.
            await rmdir(at(toDir.fh.fd, toLeaf)).catch(() => undefined);
            throw err;
          }
          return;
        } else {
          await link(at(fromDir.fh.fd, fromLeaf), at(toDir.fh.fd, toLeaf));
          await unlink(at(fromDir.fh.fd, fromLeaf));
          return;
        }
      }
      await rename(at(fromDir.fh.fd, fromLeaf), at(toDir.fh.fd, toLeaf));
    } finally {
      await closeQuietly(toDir.fh);
    }
  } finally {
    await closeQuietly(fromDir.fh);
  }
}

export interface CreateExclusiveOptions {
  /** Permission bits once the content is written; the file is created 0600 and chmodded after, so a
   *  reader never sees a world-readable empty file. */
  fileMode?: number;
  owner?: Owner;
  createParents?: boolean;
}

/**
 * Create `<anchor>/<rel>` and hand back the descriptor, or fail.
 *
 * `O_CREAT|O_EXCL|O_NOFOLLOW` is what makes this safe AND race-free: any existing entry answers
 * EEXIST, a **dangling link included** — and that is the case worth naming, because `access` and
 * `stat` both report a dangling link as absent and a create through one lands on its target.
 */
async function createExclusive(
  anchor: string,
  rel: string,
  opts: CreateExclusiveOptions,
): Promise<FileHandle> {
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (leaf === undefined) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  const dir = await walkDir(
    anchor,
    safe,
    segs,
    opts.createParents ? { owner: opts.owner } : undefined,
  );
  const dirReal = dir.real;
  let fh: FileHandle;
  try {
    fh = await open(
      at(dir.fh.fd, leaf),
      O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NOCTTY,
      0o600,
    );
  } finally {
    await closeQuietly(dir.fh);
  }
  try {
    await assertHeldAt(fh, below(dirReal, leaf), anchor, rel, safe);
    await fh.chmod(opts.fileMode ?? 0o644);
    if (opts.owner) await fh.chown(opts.owner.uid, opts.owner.gid);
    return fh;
  } catch (err) {
    // Leave nothing behind: a 0600 empty stub at a name a caller was told it could not have is
    // worse than no file, because the next attempt then fails EEXIST against our own leftover.
    // Best effort, as before: callers classify the error that stopped the create (403 for a link).
    await removeCreated(anchor, safe, fh).catch(() => undefined);
    throw err;
  }
}

/** Removes the file `fh` created, judged on its inode so a file put at the name meanwhile is kept
 *  whatever it holds, then closes `fh`. Held open until then, its inode cannot be reused. */
async function removeCreated(anchor: string, rel: string, fh: FileHandle): Promise<void> {
  try {
    await removeFileIfIdentityNoFollow(anchor, rel, await fileIdentity(fh));
  } finally {
    await closeQuietly(fh);
  }
}

/** `removeCreated`, then always throws: `err`, or both failures when the removal fails. */
async function takeBackCreated(
  anchor: string,
  rel: string,
  fh: FileHandle,
  err: unknown,
): Promise<never> {
  try {
    await removeCreated(anchor, rel, fh);
  } catch (removeErr) {
    throw new AggregateError(
      [err, removeErr],
      `${err}; removing the file it created failed too: ${removeErr}`,
    );
  }
  throw err;
}

/** Write every byte. `FileHandle.write` may write short, and a partial config file that parses is
 *  worse than one that does not. */
async function writeAll(fh: FileHandle, bytes: Buffer): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const res = await fh.write(bytes, written, bytes.length - written, written);
    written += res.bytesWritten;
  }
}

/** Write `bytes` into the file `createExclusive` just made for this call, then close it. A write
 *  or sync that fails takes the file back rather than leaving it half-written at its name. */
async function fillCreated(
  anchor: string,
  rel: string,
  fh: FileHandle,
  bytes: Buffer,
  durable?: boolean,
): Promise<void> {
  try {
    await writeAll(fh, bytes);
    if (durable) await fh.sync();
  } catch (err) {
    return takeBackCreated(anchor, rel, fh, err);
  }
  await closeQuietly(fh);
}

/** Replace what `fh` holds with `next`, on the same inode. A write that fails while the process
 *  lives puts `original` back and rethrows; if the put-back fails too, both errors are thrown. */
export async function replaceHeldBytes(
  fh: FileHandle,
  next: Buffer,
  original: Buffer,
): Promise<void> {
  await fh.truncate(0);
  try {
    await writeAll(fh, next);
  } catch (err) {
    try {
      await fh.truncate(0);
      await writeAll(fh, original);
    } catch (putBackErr) {
      throw new AggregateError(
        [err, putBackErr],
        `${err}; putting the original bytes back failed too: ${putBackErr}`,
      );
    }
    throw err;
  }
}

export type WriteMode = 'create-exclusive' | 'overwrite-in-place' | 'replace-atomic';

/** An in-place rewrite holds the old bytes to put back on a failed write, so it caps their size. */
const OVERWRITE_IN_PLACE_MAX_BYTES = 64 * 1024 * 1024;

export interface WriteFileOptions {
  journal?: JournalFileOperation;
  /** Default `replace-atomic`. */
  mode?: WriteMode;
  /** Permission bits. `replace-atomic` defaults to the REPLACED file's mode, then 0644. */
  fileMode?: number;
  /** Owner. `replace-atomic` defaults to the REPLACED file's owner — without that, every rewrite
   *  hands a uid-1000 file back to root and the agent that owned it can no longer write it. */
  owner?: Owner;
  createParents?: boolean;
  /** fsync the content before it becomes visible. */
  durable?: boolean;
  /** `replace-atomic` only: replace a symbolic link standing at the name instead of refusing it.
   *  For a file Haive GENERATES and nobody else may own, where a link planted at its name would
   *  otherwise block every later write. The final rename replaces the link as a link, so its target
   *  is never touched, and neither its owner nor its mode is inherited. Anything else at the name —
   *  a directory, a device — is still refused. */
  replaceLeafLink?: boolean;
}

/**
 * Write `<anchor>/<rel>`, following nothing. A MUTATION throughout: a link anywhere throws.
 *
 * Never `O_TRUNC`. That flag truncates as part of the open, i.e. before anything has verified what
 * was opened, so a file swapped for a link between the walk and the open is emptied through the
 * link. Truncation happens only after `fstat` and the descriptor check have passed.
 *
 * Three modes, because the right one depends on who else is reading the file:
 * - `replace-atomic` (default) — write a temp beside it and rename over. A concurrent reader sees
 *   the old bytes or the new ones, never a half-written file. For anything parsed by a machine.
 *   A write also removes that name's temps a dead process left, once they are an hour old.
 * - `overwrite-in-place` — keeps the inode, owner and mode, for a file something holds open or
 *   whose identity matters.
 * - `create-exclusive` — refuses to replace anything at all. A write that fails while the process
 *   lives takes back the file it created, so the name is free again.
 */
export async function writeFileNoFollow(
  anchor: string,
  rel: string,
  data: string | Buffer,
  opts: WriteFileOptions = {},
): Promise<'created' | 'overwritten'> {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  if (opts.journal) {
    const result = await journalMutation(
      anchor,
      rel,
      opts.journal,
      'create',
      1024 * 1024,
      () => bytes,
      bytes,
    );
    if (result !== 'created') throw new Error('journal file was not created');
    return 'created';
  }
  const mode = opts.mode ?? 'replace-atomic';

  if (mode === 'create-exclusive') {
    const fh = await createExclusive(anchor, rel, opts);
    await fillCreated(anchor, rel, fh, bytes, opts.durable);
    return 'created';
  }

  const safe = toSafeRel(rel);

  if (mode === 'overwrite-in-place') {
    // `openVerified` refuses a link or a non-regular file and verifies the descriptor, so the
    // rewrite below cannot reach anything but the file this call resolved.
    const fh = await openVerified(anchor, safe, 'read-write');
    try {
      const before = await fh.stat();
      if (before.size > OVERWRITE_IN_PLACE_MAX_BYTES) {
        throw new RangeError(
          `${rel} is ${before.size} bytes, over the ${OVERWRITE_IN_PLACE_MAX_BYTES} an in-place rewrite holds to put back`,
        );
      }
      const original = await fh.readFile();
      // Owner and mode first: a refusal then leaves the old bytes, and a failed write puts them back.
      if (opts.owner) await fh.chown(opts.owner.uid, opts.owner.gid);
      if (opts.fileMode !== undefined) await fh.chmod(opts.fileMode);
      try {
        await replaceHeldBytes(fh, bytes, original);
      } catch (err) {
        await fh.chown(before.uid, before.gid).catch(() => undefined);
        await fh.chmod(before.mode & 0o7777).catch(() => undefined);
        throw err;
      }
      if (opts.durable) await fh.sync();
    } finally {
      await closeQuietly(fh);
    }
    return 'overwritten';
  }

  const segs = segments(safe);
  const leaf = segs.pop();
  if (leaf === undefined) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  const found = await lstatNoFollow(anchor, safe, { strict: true });
  if (found !== null && found.kind === 'symlink' && !opts.replaceLeafLink) {
    throw new PathContainmentError('link', anchor, rel, safe);
  }
  // A link being replaced is not a file whose owner or mode the new one should carry on.
  const existing = found !== null && found.kind === 'symlink' ? null : found;
  if (existing !== null && existing.kind !== 'file') {
    throw new PathContainmentError('not-regular-file', anchor, rel, safe);
  }

  // Dotted and pid/uuid-suffixed so two writers cannot collide and a leftover is recognisable.
  const tmpRel = [...segs, `.${leaf}.haive-tmp-${process.pid}-${randomUUID()}`].join('/');
  const inherited = existing ? { uid: existing.stats.uid, gid: existing.stats.gid } : null;
  const fh = await createExclusive(anchor, tmpRel, {
    createParents: opts.createParents,
    owner: opts.owner,
    fileMode: opts.fileMode ?? (existing ? existing.stats.mode & 0o777 : 0o644),
  });
  // An INHERITED owner is a courtesy — it keeps a uid-1000 file out of root's hands across a
  // rewrite — so a writer that cannot set it proceeds instead of failing. An owner the CALLER asked
  // for stays strict, because there the hand-over is the whole point of passing it.
  if (!opts.owner && inherited) {
    await fh.chown(inherited.uid, inherited.gid).catch(() => undefined);
  }
  let renamed = false;
  try {
    await writeAll(fh, bytes);
    if (opts.durable) await fh.sync();
    await fh.close();
    await renameNoFollow(anchor, tmpRel, safe);
    renamed = true;
  } finally {
    await closeQuietly(fh);
    if (!renamed) await removeNoFollow(anchor, tmpRel).catch(() => undefined);
  }
  await sweepStaleTemps(anchor, segs, leaf);
  return found === null ? 'created' : 'overwritten';
}

// Age, not pid: a restarted container reuses pids, and a live writer's temp is fresh.
async function sweepStaleTemps(anchor: string, dirSegs: string[], leaf: string): Promise<void> {
  const prefix = `.${leaf}.haive-tmp-`;
  try {
    const dir = await walkDir(anchor, toSafeRel(dirSegs.join('/')), [...dirSegs]);
    try {
      const dirStat = await dir.fh.stat({ bigint: true });
      const key = `${dirStat.dev}:${dirStat.ino}`;
      const start = sweepCursors.get(key) ?? 0;
      const budget = { entries: SWEEP_MAX_ENTRIES, temps: SWEEP_MAX_TEMPS, parks: SWEEP_MAX_PARKS };
      const sweepOne = async (name: string): Promise<void> => {
        if (
          parkRecoveryOnWrites &&
          PARK_NAME.test(name.endsWith('.name') ? name.slice(0, -5) : name)
        ) {
          budget.parks -= 1;
          await recoverStalePark(dir, anchor, dirSegs.join('/'), name, key);
        }
        if (!name.startsWith(prefix)) return;
        const suffix = name.slice(prefix.length);
        if (!TEMP_SUFFIX.test(suffix) || Number(suffix.slice(0, suffix.indexOf('-'))) >= PID_MAX) {
          return;
        }
        // Held until its removal is done, so its inode cannot be reused by a replacement. O_PATH
        // stats a FIFO or device without opening it as one.
        const fh = await open(at(dir.fh.fd, name), O_PATH | O_NOFOLLOW).catch(() => null);
        if (fh === null) return;
        try {
          const st = await fh.stat({ bigint: true });
          if (st.isFile() && Date.now() - Number(st.mtimeMs) > STALE_TEMP_MS) {
            if (budget.temps-- <= 0) return;
            await removeFileIfIdentityNoFollow(anchor, [...dirSegs, name].join('/'), {
              dev: st.dev,
              ino: st.ino,
            });
          }
        } catch {
          // best effort: a sweep never fails the write it follows
        } finally {
          await closeQuietly(fh);
        }
      };
      // Streamed and capped: the directory is the repository's, so its size is not ours to choose.
      // Each write examines the next window, wrapping at the end, so every temp is reached in time.
      const pass = async (skip: number, stopAt: number): Promise<number> => {
        let index = 0;
        for await (const entry of await opendir(fdPath(dir.fh.fd), { bufferSize: 32 })) {
          index += 1;
          if (index <= skip) continue;
          if (index > stopAt) return 0;
          if (budget.entries <= 0 || budget.temps <= 0 || budget.parks <= 0) return index - 1;
          budget.entries -= 1;
          await sweepOne(entry.name);
        }
        return 0;
      };
      let next = await pass(start, Number.POSITIVE_INFINITY);
      if (next === 0 && start > 0) next = await pass(0, start);
      sweepCursors.delete(key);
      if (next > 0) {
        sweepCursors.set(key, next);
        if (sweepCursors.size > SWEEP_CURSORS_MAX) {
          const oldest = sweepCursors.keys().next().value;
          if (oldest !== undefined) sweepCursors.delete(oldest);
        }
      }
    } finally {
      await closeQuietly(dir.fh);
    }
  } catch {
    // as above
  }
}

export interface UpdateFileOptions {
  /** Create the file when it is absent, handing `update` a `null` current. Without this an absent
   *  file rethrows ENOENT, because a read-modify-write of a file nobody wrote is a caller bug. */
  create?: boolean;
  /** Only applied to a file this call CREATES; an existing file keeps its own mode and owner, which
   *  is the whole point of updating in place. */
  fileMode?: number;
  owner?: Owner;
  createParents?: boolean;
  /** Refuse a file larger than this rather than read part of it: `update` receives the WHOLE
   *  content and writes back what it returns, so a truncated read would delete the remainder. */
  maxBytes?: number;
}

/**
 * Read-modify-write `<anchor>/<rel>` over ONE descriptor, following nothing. A mutation: a link
 * anywhere throws.
 *
 * One descriptor is the point. Reading a path and then writing it are two resolutions, and between
 * them the file can become a link — so the read and the write here are the same open, verified once.
 * For the AGENTS.md marker upserts and the KB appends, which is what this exists for.
 *
 * NEVER `fh.writeFile` after `fh.readFile`: that writes at the handle's CURRENT offset, which the
 * read left at the old EOF, and `truncate` does not move it — so the file comes back with a hole in
 * front of the new content. `writeAll` writes at explicit positions from 0.
 *
 * Not crash-atomic, unlike `replace-atomic`: a crash mid-write leaves a truncated file. That is the
 * trade for keeping the inode, the owner and the mode, and it is why `replace-atomic` stays the
 * default for anything a machine parses. Node has no `flock`, so two concurrent updaters are
 * serialized at step level or not at all. A write that fails while the process lives puts the
 * bytes it read back, or, for a file it created, takes that file back.
 *
 * `unchanged` is returned — and nothing written — when `update` returns `null` or the identical
 * string, so a re-run that has nothing to add does not touch the file's mtime.
 *
 * A write over a file that is not valid UTF-8 throws `NotUtf8Error` and writes nothing.
 */
export async function updateFileNoFollow(
  anchor: string,
  rel: string,
  update: (current: string | null) => string | null | Promise<string | null>,
  opts: UpdateFileOptions = {},
): Promise<'created' | 'updated' | 'unchanged'> {
  const safe = toSafeRel(rel);

  let fh: FileHandle;
  try {
    fh = await openVerified(anchor, safe, 'read-write');
  } catch (err) {
    // A containment refusal is never softened: this is a mutation, so a link or an out-of-tree
    // component throws. Absence is the one case with another answer, and only when asked for.
    if (isPathContainmentError(err) || !ABSENT.has(errno(err) ?? '')) throw err;
    if (!opts.create) throw err;
    const next = await update(null);
    if (next === null) return 'unchanged';
    const created = await createExclusive(anchor, safe, {
      createParents: opts.createParents,
      fileMode: opts.fileMode,
      owner: opts.owner,
    });
    await fillCreated(anchor, safe, created, Buffer.from(next, 'utf8'));
    return 'created';
  }

  try {
    const size = (await fh.stat()).size;
    if (opts.maxBytes !== undefined && size > opts.maxBytes) {
      throw new Error(`${rel} is ${size} bytes, over the ${opts.maxBytes} byte update cap`);
    }
    const buf = Buffer.allocUnsafe(size);
    let filled = 0;
    while (filled < size) {
      const { bytesRead } = await fh.read(buf, filled, size - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const original = buf.subarray(0, filled);
    const current = original.toString('utf8');
    const next = await update(current);
    if (next === null || next === current) return 'unchanged';
    if (!isUtf8(original)) throw new NotUtf8Error(rel);
    await replaceHeldBytes(fh, Buffer.from(next, 'utf8'), original);
    return 'updated';
  } finally {
    await closeQuietly(fh);
  }
}

/**
 * The link's own TARGET TEXT, or `null` when the entry is absent or is not a link.
 *
 * Reading a link is not following one. `readlink(2)` never resolves its last component, and the
 * parents are walked exactly as every other primitive walks them, so nothing here resolves a name
 * the caller did not hold. What it exists for is a convention check: onboarding may SKIP a
 * `CLAUDE.md` that is merely a link to `AGENTS.md`, because the target is handled at its own path,
 * while any other link stays refused by whatever mutation would have touched it.
 */
export async function readLinkNoFollow(
  anchor: string,
  rel: string,
  opts: StrictOption = {},
): Promise<string | null> {
  const safe = toSafeRel(rel);
  return readResult(
    opts.strict,
    async () => {
      const segs = segments(safe);
      const leaf = segs.pop();
      if (leaf === undefined) throw new PathContainmentError('not-regular-file', anchor, rel, '');
      const dir = await walkDir(anchor, safe, segs);
      try {
        const st = await lstat(at(dir.fh.fd, leaf));
        if (!st.isSymbolicLink()) return null;
        return await readlink(at(dir.fh.fd, leaf));
      } finally {
        await closeQuietly(dir.fh);
      }
    },
    opts.rethrow,
  );
}

// walkDir holds O_PATH descriptors, which Linux cannot fsync. Reopen the held inode,
// never the repository-controlled pathname, with a readable directory descriptor.
async function syncHeldDirectory(dir: HeldDir): Promise<void> {
  const readable = await open(fdPath(dir.fh.fd), O_RDONLY | O_DIRECTORY);
  try {
    await readable.sync();
  } finally {
    await closeQuietly(readable);
  }
}

/** Flush directory entries, including a rename that succeeded before an earlier retry. */
export async function syncDirectoryNoFollow(anchor: string, rel: string): Promise<void> {
  const safe = toSafeRel(rel);
  const dir = await walkDir(anchor, safe, segments(safe));
  try {
    await syncHeldDirectory(dir);
  } finally {
    await closeQuietly(dir.fh);
  }
}

/** Only known entry-local failures may finish a legacy sweep with counted skips.
 * Unknown errors (including disk, permission and programming faults) must reach repo backoff. */
export function worktreeAliasSkipKind(err: unknown): string | undefined {
  if (err instanceof PathContainmentError) return 'unreadable_entry';
  if (err instanceof NotUtf8Error) return 'non_utf8_name';
  switch (errno(err)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'vanished';
    case 'ELOOP':
      return 'unreadable_entry';
    case 'EDIRENTRYLIMIT':
      return 'oversized_directory';
    case 'EALIASSIZELIMIT':
      return 'oversized_file';
    case 'EALIASRECOVERYNAME':
      return 'foreign_park';
    case 'EALIASCHANGED':
      return 'source_changed';
    default:
      return undefined;
  }
}

export const COPY_REPLACE_MAX_BYTES = 256 * 1024 * 1024;

/** Detach a legacy alias through held descriptors. Copy and verify while the public name
 * remains present, then atomically rename the complete private copy over it. A writer already
 * holding the old inode can still write it; this does not revoke open descriptors. */
export async function copyReplaceFileIfIdentityNoFollow(
  anchor: string,
  rel: string,
  identity: FileIdentity,
  opts: { internalNames: number; maxBytes?: number },
): Promise<'replaced' | 'unneeded' | 'changed' | 'absent'> {
  const maxBytes = opts.maxBytes ?? COPY_REPLACE_MAX_BYTES;
  if (
    !Number.isSafeInteger(opts.internalNames) ||
    opts.internalNames < 1 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0
  )
    throw new RangeError('Invalid copy limits');
  const safe = toSafeRel(rel);
  const segs = segments(safe);
  const leaf = segs.pop();
  if (!leaf) throw new PathContainmentError('invalid-path', anchor, rel, rel);
  const dir = await walkDir(anchor, safe, segs);
  // A namespace owned by this serialized sweep permits immediate crash cleanup. Ordinary
  // atomic-writer temps may still be live and retain their age policy.
  const tmp = `.${parkLeaf(leaf)}.haive-alias-tmp-${process.pid}-${randomUUID()}`;
  let original: FileHandle | undefined;
  let copy: FileHandle | undefined;
  let tempExists = false;
  try {
    const before = await lstat(at(dir.fh.fd, leaf), { bigint: true }).catch((err: unknown) => {
      if (errno(err) === 'ENOENT') return null;
      throw err;
    });
    if (!before) return 'absent';
    if (!before.isFile() || before.dev !== identity.dev || before.ino !== identity.ino)
      return 'changed';
    if (before.nlink <= BigInt(opts.internalNames)) return 'unneeded';
    if (before.size > BigInt(maxBytes))
      throw Object.assign(new RangeError('Hard-link copy exceeds byte limit'), {
        code: 'EALIASSIZELIMIT',
      });
    original = await open(at(dir.fh.fd, leaf), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY);
    const st = await original.stat({ bigint: true });
    if (!st.isFile() || st.dev !== identity.dev || st.ino !== identity.ino) return 'changed';
    await assertHeldAt(original, below(dir.real, leaf), anchor, safe, safe);
    if (st.nlink <= BigInt(opts.internalNames)) return 'unneeded';
    if (st.size > BigInt(maxBytes))
      throw Object.assign(new RangeError('Hard-link copy exceeds byte limit'), {
        code: 'EALIASSIZELIMIT',
      });
    copy = await open(at(dir.fh.fd, tmp), O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    tempExists = true;
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    while (position < Number(st.size)) {
      const { bytesRead } = await original.read(
        buffer,
        0,
        Math.min(buffer.length, Number(st.size) - position),
        position,
      );
      if (!bytesRead)
        throw Object.assign(new Error('Hard-link source changed during copy'), {
          code: 'EALIASCHANGED',
        });
      let written = 0;
      while (written < bytesRead) {
        const result = await copy.write(buffer, written, bytesRead - written, position + written);
        if (!result.bytesWritten) throw new Error('Hard-link copy made no progress');
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await copy.chown(Number(st.uid), Number(st.gid));
    await copy.chmod(Number(st.mode & 0o777n));
    await copy.utimes(Number(st.atimeNs) / 1e9, Number(st.mtimeNs) / 1e9);
    await copy.sync();
    await assertHeldAt(dir.fh, dir.real, anchor, safe, segs.join('/'));
    await assertHeldAt(copy, below(dir.real, tmp), anchor, safe, safe);
    await assertHeldAt(original, below(dir.real, leaf), anchor, safe, safe);
    const finalSource = await original.stat({ bigint: true });
    if (
      finalSource.size !== st.size ||
      finalSource.mtimeNs !== st.mtimeNs ||
      finalSource.ctimeNs !== st.ctimeNs
    )
      throw Object.assign(new Error('Hard-link source changed during copy'), {
        code: 'EALIASCHANGED',
      });
    const publicSource = await lstat(at(dir.fh.fd, leaf), { bigint: true });
    if (publicSource.dev !== identity.dev || publicSource.ino !== identity.ino) return 'changed';
    // rename replaces the directory entry atomically; there is never a missing public name.
    // A save between the final identity check and rename is the unavoidable name-based syscall race.
    await rename(at(dir.fh.fd, tmp), at(dir.fh.fd, leaf));
    tempExists = false;
    await syncHeldDirectory(dir);
    return 'replaced';
  } finally {
    if (original) await closeQuietly(original);
    if (copy) await closeQuietly(copy);
    if (tempExists) await unlink(at(dir.fh.fd, tmp)).catch(() => undefined);
    await closeQuietly(dir.fh);
  }
}

export const WORKTREE_ALIAS_RECOVERY_OPERATIONS = 1;

/** Explicit worker sweep recovery. Reads never invoke this mutation. Per-entry failures are
 * counted, so a foreign park cannot prevent recovery of its siblings. Retained old versions
 * are recovered under this directory's ignored .haive/alias-recovery, never discarded.
 * Each call considers at most maxOperations names (one by default). Resume the same listing
 * at nextIndex; no held descriptors survive the call, so callers can yield or stop safely. */
export async function recoverWorktreeAliasArtifactsNoFollow(
  anchor: string,
  rel: string,
  names: readonly string[],
  opts: { staleTempMs?: number; startIndex?: number; maxOperations?: number } = {},
): Promise<{ changed: boolean; foreignParks: number; nextIndex: number }> {
  const startIndex = opts.startIndex ?? 0;
  const maxOperations = opts.maxOperations ?? WORKTREE_ALIAS_RECOVERY_OPERATIONS;
  if (
    !Number.isSafeInteger(startIndex) ||
    startIndex < 0 ||
    startIndex > names.length ||
    !Number.isSafeInteger(maxOperations) ||
    maxOperations < 1
  )
    throw new RangeError('Invalid artifact recovery budget');
  const endIndex = Math.min(names.length, startIndex + maxOperations);
  const safe = toSafeRel(rel);
  const dir = await walkDir(anchor, safe, segments(safe));
  let changed = false,
    foreignParks = 0;
  try {
    for (let index = startIndex; index < endIndex; index++) {
      const name = names[index]!;
      if (name.includes('/') || name === '.' || name === '..' || name.includes('\0'))
        throw new PathContainmentError('invalid-path', anchor, rel, name);
      const base = name.endsWith('.name') ? name.slice(0, -5) : name;
      const aliasPark = ALIAS_PARK_NAME.test(base);
      const park = PARK_NAME.test(base);
      const kept = /^\..+\.haive-alias-kept-[0-9a-f-]+$/.test(name);
      const aliasTemp = /^\..+\.haive-alias-tmp-[1-9][0-9]*-[0-9a-f-]+$/.test(name);
      const temp = /^\..+\.haive-tmp-[1-9][0-9]*-[0-9a-f-]+$/.test(name);
      if (!aliasPark && !park && !kept && !temp && !aliasTemp) {
        if (/\.haive-(?:alias-(?:park|kept|tmp)|park|tmp)-/.test(name)) foreignParks++;
        continue;
      }
      try {
        const st = await lstat(at(dir.fh.fd, name));
        if (!st.isFile()) {
          foreignParks++;
          continue;
        }
        await assertHeldAt(dir.fh, dir.real, anchor, safe, safe);
        if (aliasTemp || (temp && Date.now() - st.mtimeMs >= (opts.staleTempMs ?? STALE_PARK_MS))) {
          await unlink(at(dir.fh.fd, name));
          changed = true;
        } else if (kept) {
          const parent = await dir.fh.stat();
          await renameNoFollow(
            anchor,
            `${safe}/${name}`,
            `${safe}/.haive/alias-recovery/${randomUUID()}`,
            {
              createParents: true,
              noReplace: true,
              mode: 0o755,
              owner: { uid: parent.uid, gid: parent.gid },
            },
          );
          changed = true;
        } else if (aliasPark) {
          await recoverAliasPark(dir, anchor, safe, name);
          changed = true;
        } else if (park) {
          // Keep the ordinary age/reconstruction policy, but let this sweep aggregate its
          // warnings without exposing absolute anchor paths or emitting per-entry logs.
          const held = await dir.fh.stat({ bigint: true });
          await recoverStalePark(dir, anchor, safe, name, `${held.dev}:${held.ino}`, true);
          const remains = await lstat(at(dir.fh.fd, name)).catch((err: unknown) => {
            if (errno(err) === 'ENOENT') return null;
            throw err;
          });
          if (remains) foreignParks++;
          else changed = true;
        } else if (temp) foreignParks++;
      } catch (err) {
        if (!worktreeAliasSkipKind(err)) throw err;
        if (errno(err) !== 'ENOENT') foreignParks++;
      }
    }
    return { changed, foreignParks, nextIndex: endIndex };
  } finally {
    await closeQuietly(dir.fh);
  }
}

/** Alias parks belong only to the serialized one-time sweep, so its next pass can recover them
 * immediately. If publication or another save already filled the public name, retain BOTH byte
 * versions under an ignored recovery directory, detached by the same sweep if linked outside. */
async function recoverAliasPark(
  dir: HeldDir,
  anchor: string,
  rel: string,
  entry: string,
): Promise<void> {
  const parked = entry.endsWith('.name') ? entry.slice(0, -5) : entry;
  const match = ALIAS_PARK_NAME.exec(parked);
  if (!match) return;
  const st = await lstat(at(dir.fh.fd, parked)).catch((err: unknown) => {
    if (errno(err) === 'ENOENT') return null;
    throw err;
  });
  if (st === null) {
    if (entry.endsWith('.name'))
      await unlink(at(dir.fh.fd, entry)).catch((err: unknown) => {
        if (errno(err) !== 'ENOENT') throw err;
      });
    return;
  }
  if (!st.isFile()) throw new PathContainmentError('not-regular-file', anchor, rel, parked);
  let leaf = match[1]!;
  if (Buffer.byteLength(leaf) >= PARK_LEAF_MAX_BYTES - 3)
    leaf = await originalParkLeaf(dir, parked, leaf, anchor, rel);
  if (leaf === '.' || leaf === '..')
    throw new PathContainmentError('invalid-path', anchor, rel, leaf);
  await assertHeldAt(dir.fh, dir.real, anchor, rel, rel);
  try {
    await restoreNoReplace(dir, parked, leaf);
  } catch (err) {
    if (errno(err) !== 'EEXIST') throw err;
    const parent = await dir.fh.stat();
    await renameNoFollow(
      anchor,
      `${rel}/${parked}`,
      `${rel}/.haive/alias-recovery/${randomUUID()}`,
      {
        createParents: true,
        noReplace: true,
        mode: 0o755,
        owner: { uid: parent.uid, gid: parent.gid },
      },
    );
  }
  await unlink(at(dir.fh.fd, `${parked}.name`)).catch((err: unknown) => {
    if (errno(err) !== 'ENOENT') throw err;
  });
}
