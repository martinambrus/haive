import { createHash, randomUUID } from 'node:crypto';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import {
  chownNoFollow,
  copyFileNoFollow,
  ensureDirNoFollow,
  isPathContainmentError,
  lstatNoFollow,
  readdirNoFollow,
  readFileNoFollow,
  relUnder,
  removeNoFollow,
  walkFilesNoFollow,
  writeFileNoFollow,
} from '@haive/shared/fs-safe';
import path from 'node:path';

/** Where a KB miner stages an entry's body before the step files it. Inside the
 *  workspace so the agent can write it with ordinary tools, and under `.haive/` beside
 *  the spec artifacts rather than in the knowledge base itself — a draft that never
 *  reaches `apply` must not look like a published KB page. */
export const KB_DRAFT_DIR = '.haive/kb-draft';
export const KB_BODY_MAX_BYTES = 1024 * 1024;
export const KB_KEEP_MAX_BYTES = 8 * 1024 * 1024;

export interface KbSection {
  heading: string;
  body: string;
}

/** Parse `entryToMarkdown`'s own output back into sections.
 *
 *  Safe to round-trip because this is OUR format, not a guess at markdown: the renderer
 *  emits `# title` then `## heading` blocks, so splitting on level-2 headings is its exact
 *  inverse. The `## Source files` block the renderer appends is dropped rather than
 *  returned as a section — `apply` re-adds it from the entry's own `sourceFiles`, and
 *  keeping it would duplicate the list on every re-render. */
export function parseSectionsFromMarkdown(markdown: string): KbSection[] {
  const sections: KbSection[] = [];
  let heading: string | null = null;
  let body: string[] = [];
  const flush = (): void => {
    if (heading === null) return;
    if (heading.trim().toLowerCase() !== 'source files') {
      sections.push({ heading: heading.trim(), body: body.join('\n').trim() });
    }
    heading = null;
    body = [];
  };
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^##\s+(.*)$/.exec(line);
    if (m) {
      flush();
      heading = m[1]!;
      continue;
    }
    if (heading !== null) body.push(line);
  }
  flush();
  return sections;
}

export class KbBodyPathError extends Error {
  constructor(
    message: string,
    readonly code = 'KB_BODY_REFUSED',
  ) {
    super(message);
  }
}

/** Resolve a declared body path to an absolute path inside the workspace.
 *
 *  Refused rather than repaired when it escapes: every legitimate producer can name a
 *  path without `..`, so its presence is a payload to reject, not one to clean up — the
 *  same stance the attachment rules take. An absolute path is refused for the same
 *  reason: the agent was told where to write. */
export function resolveKbBodyPath(repoPath: string, declared: string): string {
  if (declared.length === 0) throw new KbBodyPathError('bodyPath is empty');
  if (path.isAbsolute(declared))
    throw new KbBodyPathError(`bodyPath must be relative: ${declared}`);
  const abs = path.resolve(repoPath, declared);
  const root = path.resolve(repoPath, KB_DRAFT_DIR);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new KbBodyPathError(`bodyPath must sit under ${KB_DRAFT_DIR}: ${declared}`);
  }
  return abs;
}

/** Resolve a declared body path to a file that is REALLY inside the draft dir.
 *
 *  `resolveKbBodyPath` is lexical, and lexical is not enough: the sandboxed agent owns this
 *  directory and can drop a symlink in it. The worker runs as ROOT, so following one reads a
 *  file the agent could never open itself and publishes it as trusted KB output — VERIFIED by
 *  a reviewer's reproduction, which returned the contents of an external mode-0600 file
 *  through these readers.
 *
 *  `realpath` collapses every link in the chain — the final component AND any intermediate
 *  directory — and the result is re-tested against the REAL draft root, so a link is refused
 *  wherever it sits. The regular-file check then rejects a fifo or device, which would hang or
 *  misread rather than escape. TOCTOU is not a live concern here: the CLI has exited by the
 *  time apply reads these, and nothing else writes the directory. */
/** How much clock slop to forgive when deciding a body predates its run.
 *
 *  The invocation's `started_at` comes from the worker's clock and the mtime from the
 *  filesystem's; both are the same host here, so the gap should be zero. A false REJECTION
 *  discards a body the agent really did write, which is the worse direction to be wrong in,
 *  so a couple of seconds are forgiven. Negligible against the minutes-long gap that an
 *  actual stale body carries. */
const STALE_BODY_GRACE_MS = 2_000;

async function resolveStagedRel(
  repoPath: string,
  declared: string,
  notBefore?: Date,
): Promise<{ rel: string; size: number }> {
  // The lexical gate runs FIRST and unchanged: it rejects an absolute path and any `.`/`..` segment
  // and throws this module's own error, which every caller reports per item.
  const rel = relUnder(repoPath, resolveKbBodyPath(repoPath, declared));

  // The walk refuses a link at ANY component, which is what the `realpath` pair was reaching for
  // and could not do safely — it resolved the whole chain and then acted on the resolved string.
  //
  // A containment refusal is translated into THIS module's error type on purpose: `resolveBodies`,
  // 08 and 09_2 all catch `KbBodyPathError` per item, so a raw `PathContainmentError` would escape
  // those handlers and fail the whole step over one bad body. Same rule as #135.
  let info;
  try {
    info = await lstatNoFollow(repoPath, rel, { strict: true });
  } catch (err) {
    if (!isPathContainmentError(err)) throw err;
    throw new KbBodyPathError(`bodyPath resolves outside ${KB_DRAFT_DIR}: ${declared}`);
  }
  if (info === null)
    throw new KbBodyPathError(`bodyPath declared but not written: ${declared}`, 'KB_BODY_MISSING');
  // A link at the LEAF is reported as `symlink` rather than refused by the walk, so it lands here —
  // and it is the containment case, not a "wrong file type" one, so it keeps that message.
  if (info.kind === 'symlink') {
    throw new KbBodyPathError(`bodyPath resolves outside ${KB_DRAFT_DIR}: ${declared}`);
  }
  if (info.kind !== 'file') {
    throw new KbBodyPathError(`bodyPath is not a regular file: ${declared}`);
  }
  const st = info.stats;
  // A body older than the run that declared it is not that run's work. Body paths are
  // deterministic, so an attempt that declares a path and fails to write it would otherwise
  // publish whatever an EARLIER attempt left at the same name. `prepareAgentWritableDir` now
  // empties the directory from `llm.prepareWorkspace`, which the runner awaits on every
  // dispatch it WINS, so a re-dispatch that skips detect starts from nothing too — MEASURED
  // on cbf0be06, where it did not: 14 bodies from an attempt killed by a worker restart were
  // still on disk when its replacement began, and only the agent happening to rewrite every
  // path it declared kept stale content out of the knowledge base. This check is the backstop
  // for that, kept because a future dispatch path that forgets the hook must fail loudly
  // rather than silently publish a body no agent wrote in this run.
  if (notBefore && st.mtimeMs < notBefore.getTime() - STALE_BODY_GRACE_MS) {
    throw new KbBodyPathError(
      `bodyPath predates this run — left by an earlier attempt: ${declared}`,
      'KB_BODY_STALE',
    );
  }
  return { rel, size: st.size };
}

async function readStagedBody(
  repoPath: string,
  declared: string,
  notBefore: Date | undefined,
  maxBytes: number,
  strict: boolean,
): Promise<string | null> {
  const { rel } = await resolveStagedRel(repoPath, declared, notBefore);
  const file = await readFileNoFollow(repoPath, rel, { strict, maxBytes });
  // A prefix can be valid markdown on its own. Never publish it as the whole body.
  if (file?.truncated) {
    throw new KbBodyPathError('Staged body exceeds the byte limit', 'KB_BODY_TOO_LARGE');
  }
  return file ? file.data.toString('utf8') : null;
}

/** Read one staged body and return its sections.
 *
 *  A declared-but-missing file THROWS instead of yielding an empty entry: the index said
 *  the agent wrote it, and publishing a blank page under a canonical KB name is worse
 *  than failing the entry — an empty ARCHITECTURE.md reads as "this project has no
 *  architecture" to every later reader, human and agent. */
export async function readKbBodyFile(
  repoPath: string,
  declared: string,
  notBefore?: Date,
  maxBytes = KB_BODY_MAX_BYTES,
): Promise<KbSection[]> {
  const text = await readStagedBody(repoPath, declared, notBefore, maxBytes, true);
  if (text === null) {
    throw new KbBodyPathError(`bodyPath declared but not written: ${declared}`, 'KB_BODY_MISSING');
  }
  const sections = parseSectionsFromMarkdown(text);
  if (sections.length === 0) {
    throw new KbBodyPathError(
      `bodyPath has no \`## \` sections: ${declared}`,
      'KB_BODY_NO_SECTIONS',
    );
  }
  return sections;
}

/** Read one staged body as RAW TEXT.
 *
 *  The sibling of `readKbBodyFile` for a consumer that wants the markdown as written
 *  rather than split into sections: 09_2 proposes ONE section per answer, so its body is
 *  already the content under a single heading and parsing it into sections would discard
 *  the shape the reviewer is about to approve.
 *
 *  Empty is a failure for the same reason a missing file is: the index said the agent
 *  wrote it, and an approved-but-blank KB section is worse than one that never arrived. */
export async function readKbBodyText(
  repoPath: string,
  declared: string,
  notBefore?: Date,
  maxBytes = KB_BODY_MAX_BYTES,
): Promise<string> {
  const text = await readStagedBody(repoPath, declared, notBefore, maxBytes, false);
  if (text === null) {
    throw new KbBodyPathError(`contentPath declared but not written: ${declared}`);
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new KbBodyPathError(`contentPath is empty: ${declared}`);
  return trimmed;
}

/** Anything carrying sections that may instead be staged in a file. */
export interface WithOptionalBodyPath {
  sections?: KbSection[];
  bodyPath?: string;
}

interface BodyFailure<T> {
  item: T;
  reason: string;
  /** Only the code may go into logs. The reason can contain a model-supplied path. */
  code: string | number;
}

/** Fill `sections` from `bodyPath` where the payload staged them in a file.
 *
 *  Inline sections still win, so a model that ignores the new contract — or a
 *  `detect_output` replayed from before it existed — behaves exactly as it did. The
 *  whole point of the split is that the BODIES never travel through the response: an
 *  entire knowledge base in one fenced block hits the model's single-message ceiling,
 *  and MEASURED on a live repo that cost 4,083s and 378,008 output tokens to produce
 *  135,433 characters — 3.7x the tokens of the run before it for FEWER bytes, all of it
 *  spent shortening and re-emitting.
 *
 *  Reports failures instead of throwing: one unreadable body must not discard the
 *  fifteen entries beside it that are fine. */
export async function resolveBodies<T extends WithOptionalBodyPath>(
  repoPath: string,
  items: readonly T[],
  notBefore?: Date,
): Promise<{ resolved: T[]; failures: BodyFailure<T>[] }> {
  const resolved: T[] = [];
  const failures: BodyFailure<T>[] = [];
  for (const item of items) {
    if (Array.isArray(item.sections) && item.sections.length > 0) {
      resolved.push(item);
      continue;
    }
    if (typeof item.bodyPath !== 'string' || item.bodyPath.length === 0) {
      failures.push({ item, reason: 'no sections and no bodyPath', code: 'KB_BODY_OMITTED' });
      continue;
    }
    try {
      resolved.push({
        ...item,
        sections: await readKbBodyFile(repoPath, item.bodyPath, notBefore),
      });
    } catch (err) {
      const { name, code } = safeErrorDetails(err);
      failures.push({ item, reason: safeErrorMessage(err), code: code ?? name });
    }
  }
  return { resolved, failures };
}

async function repositoryOwner(repoPath: string) {
  const root = await lstatNoFollow(repoPath, '', { strict: true });
  if (!root) throw new Error('Repository root could not be read');
  return { uid: root.stats.uid, gid: root.stats.gid };
}

/** Create a directory the SANDBOXED AGENT can write into.
 *
 *  The worker runs as root and the CLI sandbox runs as uid 1000, so a plain `mkdir` here
 *  produces a `root:root 0755` directory the agent cannot write — MEASURED, an 8-minute
 *  run wrote zero bodies into exactly that. The repo root is already chowned to the
 *  sandbox user (`chownRepoVolume`, see 01c-ddev-env), so this matches the PARENT's
 *  ownership rather than hardcoding 1000, which keeps it correct wherever that uid
 *  differs.
 *
 *  Best-effort: on a host where chown is not permitted the directory still exists, the
 *  agent falls back to inline sections, and the step behaves as it did before any of
 *  this — a degraded path, not a broken one. */
export async function prepareAgentWritableDir(
  repoPath: string,
  relDir: string,
  logger?: DraftLogger,
): Promise<void> {
  const abs = path.resolve(repoPath, relDir);
  // EMPTY it first. Body paths are deterministic (`<id>.md`), so a retry that declares a path
  // and then fails to write it would otherwise read the PREVIOUS attempt's file and publish it
  // as this attempt's trusted output — VERIFIED by a reviewer's reproduction, where a retry
  // that wrote nothing published the prior attempt's body. Clearing here rather than only
  // after a successful apply is what makes every attempt start from nothing; it also discards
  // drafts a failed run left for diagnosis, which is the right trade — by the time anyone
  // retries, they have looked.
  await removeNoFollow(repoPath, relDir, { recursive: true });
  await ensureDirNoFollow(repoPath, relDir);
  try {
    const handOver = await repositoryOwner(repoPath);
    // Every level we created, not just the leaf: `.haive/` is root-owned from earlier
    // steps and an unwritable parent defeats a writable child.
    for (const dir of ancestorsWithin(repoPath, abs)) {
      await chownNoFollow(repoPath, relUnder(repoPath, dir), handOver);
    }
  } catch (err) {
    logger?.warn(safeErrorDetails(err), 'could not hand the draft dir to the sandbox user');
  }
}

const KEPT_ROOT = '.haive/kb-kept';
const KEPT_ATTEMPTS = 3;
const KEPT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

type DraftLogger = { warn: (obj: unknown, msg?: string) => void };

async function pruneKbDrafts(repoPath: string, task: string, logger: DraftLogger): Promise<void> {
  const cutoff = Date.now() - KEPT_AGE_MS;
  const current: { rel: string; mtime: number }[] = [];
  const warn = (err: unknown) =>
    logger.warn(safeErrorDetails(err), 'kb: could not prune kept drafts');
  const dirs = await readdirNoFollow(repoPath, KEPT_ROOT, { strict: true }).catch(warn);
  if (!dirs) return;
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const parent = `${KEPT_ROOT}/${dir.name}`;
    try {
      const attempts = [];
      for (const entry of (await readdirNoFollow(repoPath, parent, { strict: true })) ?? []) {
        if (!entry.isDirectory()) continue;
        const rel = `${parent}/${entry.name}`;
        const info = await lstatNoFollow(repoPath, rel, { strict: true });
        if (info?.kind === 'directory') attempts.push({ rel, mtime: info.stats.mtimeMs });
      }
      if (attempts.length && attempts.every((a) => a.mtime < cutoff)) {
        await removeNoFollow(repoPath, parent, { recursive: true });
      } else if (dir.name === task) {
        current.push(...attempts);
      }
    } catch (err) {
      warn(err);
    }
  }
  // Reserve one of the three slots for the attempt about to be written.
  current.sort((a, b) => b.mtime - a.mtime);
  for (const { rel } of current.slice(KEPT_ATTEMPTS - 1)) {
    await removeNoFollow(repoPath, rel, { recursive: true }).catch(warn);
  }
}

interface DraftKeepResult {
  kept: string | null;
  skipped: { name: string; reason: 'size limit' | 'copy failed' }[];
  incompleteListing: boolean;
}

/** The worker can replay this reply until the step is recorded. Leave staging intact
 * for that replay. The next dispatch empties it before the agent writes again. */
export async function keepKbDrafts(
  repoPath: string,
  taskId: string,
  paths: ReadonlySet<string | undefined>,
  logger: DraftLogger,
  { maxFileBytes = KB_BODY_MAX_BYTES, maxTotalBytes = KB_KEEP_MAX_BYTES } = {},
): Promise<DraftKeepResult> {
  const result: DraftKeepResult = { kept: null, skipped: [], incompleteListing: false };
  if (!(await readdirNoFollow(repoPath, KB_DRAFT_DIR, { strict: true }))?.length) {
    return result;
  }
  const owner = await repositoryOwner(repoPath);
  // An initial onboarding commit stages the whole tree, including both copies.
  // The agent can write staging, so an ignore file it left there is replaced unless it is ours.
  const ignore = `${KB_DRAFT_DIR}/.gitignore`;
  const present = await readFileNoFollow(repoPath, ignore, { strict: false, maxBytes: 16 });
  if (present?.data.toString('utf8') !== '*\n' || present.truncated) {
    await writeFileNoFollow(repoPath, ignore, '*\n', {
      mode: present ? 'replace-atomic' : 'create-exclusive',
      owner,
    });
  }
  const files = new Map<string, number>();
  let unresolved = false;
  for (const declared of paths) {
    if (!declared) {
      unresolved = true;
      continue;
    }
    try {
      const { rel, size } = await resolveStagedRel(repoPath, declared);
      files.set(rel, size);
    } catch (err) {
      logger.warn(safeErrorDetails(err), 'kb: could not resolve a staged draft');
      unresolved = true;
    }
  }
  // An omitted or wrong name leaves no way to tell which file holds the failed body.
  // Keep the known drafts first, then every other regular file except our ignore rule.
  if (unresolved) {
    try {
      for await (const file of walkFilesNoFollow(repoPath, KB_DRAFT_DIR)) {
        if (file.path !== '.gitignore') files.set(`${KB_DRAFT_DIR}/${file.path}`, file.size);
      }
    } catch (err) {
      // A depth or descriptor limit must not cost us the files already found.
      logger.warn(safeErrorDetails(err), 'kb: could not list all staged drafts');
      result.incompleteListing = true;
    }
  }
  if (!files.size) return result;
  const hash = createHash('sha256').update(taskId).digest('hex');
  const prefix = taskId.slice(0, 8).replace(/[^a-zA-Z0-9_-]/g, '_');
  const task = `${prefix}-${hash}`;
  const kept = `${KEPT_ROOT}/${task}/${randomUUID()}`;
  let remaining = maxTotalBytes;
  let prepared = false;
  for (const [rel, size] of files) {
    const name = rel.slice(KB_DRAFT_DIR.length + 1);
    if (size > Math.min(maxFileBytes, remaining)) {
      result.skipped.push({ name, reason: 'size limit' });
      continue;
    }
    if (!prepared) {
      await writeFileNoFollow(repoPath, `${KEPT_ROOT}/.gitignore`, '*\n', {
        createParents: true,
        replaceLeafLink: true,
        owner,
      });
      await pruneKbDrafts(repoPath, task, logger);
      prepared = true;
    }
    try {
      // Refuse a file that grew since the listing so the charged size covers the copy.
      await copyFileNoFollow(repoPath, rel, repoPath, `${kept}/${name}`, {
        createParents: true,
        owner,
        maxBytes: size,
      });
      result.kept = kept;
      remaining -= size;
    } catch (err) {
      logger.warn(safeErrorDetails(err), 'kb: could not copy a staged draft');
      result.skipped.push({ name, reason: 'copy failed' });
    }
  }
  return result;
}

/** Drop the staging dir once its bodies have been filed.
 *
 *  The drafts are scratch, and they are scratch INSIDE the repo: `.haive/` is not
 *  gitignored and `12-post-onboarding` stages files by name rather than
 *  the directory, so on an ordinary repo they sit in the user's `git status` for good —
 *  and on one onboarding has to `git init` itself (uploaded or blank) that step stages the
 *  WHOLE tree with `git add -A`, which commits every draft into the first commit.
 *
 *  Best-effort: a staging dir that will not delete is untidy, never a reason to fail a
 *  knowledge base that is already written. */
export async function discardKbDrafts(repoPath: string, logger?: DraftLogger): Promise<void> {
  try {
    await removeNoFollow(repoPath, KB_DRAFT_DIR, { recursive: true });
  } catch (err) {
    logger?.warn(safeErrorDetails(err), 'could not remove the kb draft dir');
  }
}

/** Every directory from `repoPath` (exclusive) down to `abs` (inclusive). */
function ancestorsWithin(repoPath: string, abs: string): string[] {
  const out: string[] = [];
  let cur = abs;
  const root = path.resolve(repoPath);
  while (cur !== root && cur.startsWith(root + path.sep)) {
    out.push(cur);
    cur = path.dirname(cur);
  }
  return out.reverse();
}
