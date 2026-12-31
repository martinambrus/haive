import type { BrowserObservation } from './_browser-env-guard.js';
import { browserFrameKind } from './_dependency-policy.js';
import { extractReport } from './_browser-report.js';
import { createHash, randomBytes } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import { openDirNoFollow } from '@haive/shared/fs-safe';
import {
  StepSupersededError,
  TaskCancelledError,
  type StepContext,
} from '../../step-definition.js';
import { resolveForkPoint } from '../../../orchestrator/fork-point-personas.js';
import { loadTaskForkBase } from '../../../repo/task-worktree.js';
import { CommittedSnapshotError } from '../../../repo/committed-snapshot.js';
import {
  appRunnerExec,
  appRunnerHandleForTask,
  type AppRunnerHandle,
} from '../../../sandbox/app-runner.js';
import {
  pinPrimary,
  populateReplay,
  ReplayTransferError,
  ReplayUnavailable,
  withBaseRunner,
} from '../../../sandbox/browser-base-runner.js';
import { shellQuote } from '../../../sandbox/shell-quote.js';
import { classifyRuntime, launchRecordedApp } from './_app-runtime.js';
import { readValidationSnapshot, validationSnapshotDigest } from './_validation-snapshot.js';
import type { ReplayClaim, ReplayResult, Reproduction } from './_browser-base-claim.js';

export const REPLAY_MS = 10 * 60_000;
const inconclusive = (reason: string) => ({ kind: 'inconclusive' as const, reason });

export function replayUrl(request: string, origin: string, target: string, method: string) {
  const url = URL.parse(request);
  if (
    method !== 'GET' ||
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.origin !== URL.parse(origin)?.origin ||
    url.username ||
    url.password
  )
    return null;
  // Reject action routes, method overrides, signed links and ambiguous encodings.
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname + url.search);
  } catch {
    return null;
  }
  if (
    /%|\\|[\x00-\x1f]|\b(?:action|method|delete|remove|logout|signout|submit|save|update|create|reset|confirm|activate|unsubscribe|token|key|password|secret|auth|session|signature)\b/i.test(
      decoded.replaceAll('_', ' '),
    )
  )
    return null;
  return new URL(target).origin + url.href.slice(url.origin.length);
}

export const COMPARISON_VERSION = 'HAIVE_COMPARE_V3';
export const COMPARISON_BODY_BYTES = 64 * 1024;

export function comparisonCommand(url: string, projectDir: string, limit = COMPARISON_BODY_BYTES) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('invalid comparison limit');
  // An old script ignores extra arguments and would commandeer the human tab.
  return `grep -q ${COMPARISON_VERSION} /opt/browser/browser-probe-connect.js && node /opt/browser/browser-probe-connect.js ${shellQuote(url)} --compare ${shellQuote(projectDir)} ${limit}`;
}

type Probe = {
  directGet?: boolean;
  comparison?: number;
  finalUrl?: string;
  httpStatus?: number | null;
  pageTitle?: string | null;
  bodyText?: string;
};
const exception =
  /(?<![\w.])\b(?:[\w.]+(?:Exception|Error)|E(?:CONNREFUSED|CONNRESET|ACCES|NOENT|ADDRINUSE|TIMEDOUT))\b|\bSQLSTATE\[\w+\]/;
const fatal = /\b(?:fatal|parse) error:\s+\S.{6,}/i;
const fatalName = /\b(?:fatal|parse) error\b/i;
const location = /(?<![\w-])\b[\w-]+\.[a-z\d]+\s*(?::\d+|\((?:line )?\d+\)|on line \d+)/i;
const pythonFrame = /\bFile "([^"]+)", line (\d+)/;

// Walk back from the extension. An unmatched opener starts a frame, but
// balanced route segments such as (shop) and [id] belong to the path.
function framePath(text: string, start: number, end: number) {
  // Keep the entire quoted filename, including unsupported characters.
  // A suffix of "other folder/db.py" cannot stand in for the actual path.
  const quote = text[end]!;
  if (/['"`]/.test(quote)) {
    const open = text.slice(start, end).lastIndexOf(quote);
    if (open >= 0) return text.slice(start + open + 1, end);
  }
  let parens = 0;
  let brackets = 0;
  for (let i = end - 1; i >= start; i--) {
    const ch = text[i]!;
    if (ch === ')') parens++;
    if (ch === ']') brackets++;
    if (ch === '(') parens--;
    if (ch === '[') brackets--;
    if (parens < 0 || brackets < 0 || /[\s'"`*,;]/.test(ch)) return text.slice(i + 1, end);
  }
  return text.slice(start, end);
}

const wrappers: Record<string, string> = { '(': ')', '[': ']', '`': '`', '"': '"', "'": "'" };
// Strip a wrapper only when the same word closes it: an unclosed one is the
// start of a quoted spaced path, not a quoted route.
function unwrapRoute(word: string) {
  const close = wrappers[word[0] ?? ''];
  const trimmed = word.replace(/(?<![,.;:!?])[,.;:!?]+$/, '');
  return close && trimmed.length > 2 && trimmed.endsWith(close) ? trimmed.slice(1, -1) : word;
}

// Walk only the words between this filename and the previous frame on its line.
// A path fragment can be several words away in "src/Order API Client.php".
function followsPathFragment(text: string, start: number, fileStart: number, file: string) {
  if (/^(?:\/|<root>\/|\.\/|file:\/\/)/i.test(file)) return false;
  let end = fileStart;
  while (end > start && /[ \t]/.test(text[end - 1]!)) {
    while (end > start && /[ \t]/.test(text[end - 1]!)) end--;
    let i = end;
    while (i > start && !/\s/.test(text[i - 1]!)) i--;
    // A previous line marker can be a URL port. Its attached /route is noise.
    if (i === start && start > 0) return false;
    const word = text.slice(i, end);
    const adjacent = end === fileStart - 1 && text[end] === ' ';
    if (word.includes('/')) {
      if (/^(?:and\/or|I\/O|N\/A|HTTP\/\d+(?:\.\d+)?)$/i.test(word)) return false;
      if (/^[(`"']?https?:\/\//i.test(word)) return false;
      // An earlier /checkout is request prose, also inside a wrapper it closes.
      // A bare file name after it may be the end of a spaced path, and so may
      // anything after a single space or a filesystem directory.
      const bare = unwrapRoute(word);
      return (
        adjacent ||
        !file.includes('/') ||
        !bare.startsWith('/') ||
        projectRoot.test(bare) ||
        fileSystemRoot.test(bare)
      );
    }
    // Capitalized words can split "Order Service.php" or "My Module/handler.php".
    if (
      adjacent &&
      /^\p{Lu}/u.test(file) &&
      (word === '&' || /^\p{Lu}\p{Ll}[\p{L}\p{M}]*$/u.test(word))
    )
      return true;
    if (!/^[\p{L}\p{M}\d_.&-]+$/u.test(word)) break;
    end = i;
  }
  return false;
}

// Find the line marker before validating the path or line. A failed parse
// must still reach the classifier, even if another citation already matched.
function* frameLocations(text: string) {
  const pattern =
    /(\.[a-z\d]+)(?:(?:["'`\])]?\s*(?::(?:line\s+)?|on line )|",\s*line\s+)(\d+)(?:-(\d+))?|\s*\((?:line )?(\d+)\))/gi;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const end = match.index + match[1]!.length;
    const file = framePath(text, start, end);
    const splitPath = followsPathFragment(text, start, end - file.length, file);
    start = match.index + match[0].length;
    const line = Number(match[2] ?? match[4]);
    const last = Number(match[3] ?? line);
    const valid =
      Number.isSafeInteger(line) &&
      line > 0 &&
      Number.isSafeInteger(last) &&
      last >= line &&
      !/^(?:[\w/-]|\.\d)/.test(text.slice(start, start + 2));
    yield { file, line, valid, splitPath, extensionAt: match.index };
  }
}

const sourceFile =
  /\.(?:php\d?|phtml|inc|module|theme|install|py|[cm]?[jt]sx?|vue|svelte|rb|erb|ex|java|kt|go|rs|cs|c|cpp|h|twig)$/i;
// Recognize these as possible citations without accepting them as replay evidence.
const unsupportedSource = /\.(?:cshtml|razor|exs|swift|scala|html|ya?ml)$/i;
// Directories a server or container keeps code under. A rooted fragment here is
// read as a path. Routes such as /app/dashboard are given up on purpose: the
// report then stays inconclusive.
const fileSystemRoot =
  /^\/(?:app|srv|home|opt|var|usr|tmp|mnt|workspaces?|root|data|code|etc|builds|private|Users|src|www|web|vagrant|Volumes|media|codebuild|github|projects?|sites)\//i;

const projectRoot =
  /^(?:<root>\/|\/haive\/workdir\/|\/var\/www\/html\/|\/repos\/[\w-]+\/[\w-]+\/(?:\.haive\/worktrees\/[\w.-]+\/)?|\.\/)/;

// Undefined is noise. Null means we cannot account for this possible source frame.
function projectFrame(file: string, line: number, valid: boolean, splitPath: boolean) {
  if (!sourceFile.test(file) && !unsupportedSource.test(file)) return;
  if (/^(?:https?:)?\/\/[\w.-]+$/i.test(file)) return;
  file = file.replace(/^file:\/\//i, '');
  if (!valid || /(?:^|\/)\.\.(?:\/|$)/.test(file)) return null;
  // A bare user.service.ts is indistinguishable from a host like mail.example.py.
  if (!file.includes('/') && !/^\+?[\w-]+\.[a-z\d]+$/i.test(file)) return null;
  const relative = file.replace(projectRoot, '');
  const kind = browserFrameKind(relative);
  if (kind === 'installed') return;
  if (
    splitPath ||
    !sourceFile.test(file) ||
    kind === 'ambiguous' ||
    !/^[\w./+()[\]-]+$/.test(relative) ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null;
  return relative + ':' + line;
}

function* failureIdentifiers(text: string) {
  for (const pattern of [exception, fatalName, location]) {
    for (const [token] of text.matchAll(new RegExp(pattern.source, 'gi'))) {
      yield digest(token.toLowerCase());
      if (pattern === exception && token.includes('.'))
        yield digest(token.slice(token.lastIndexOf('.') + 1).toLowerCase());
    }
  }
  for (const { file, line } of frameLocations(text))
    yield digest(path.basename(file).toLowerCase() + ':' + line);
}

/** A tester report that names an exception or fatal error, not only a source location. */
export function namesException(text: string) {
  return exception.test(text) || fatal.test(text);
}

// Check each extension at its own offset, so a parsed citation cannot excuse
// another occurrence. Only the last suffix of a name such as view.html.erb counts.
const CITATION_WINDOW = 32;
// Require a complete token. In particular, a trailing :line, #Lline or
// (line,column) keeps a query value, status or version suspect.
const queryValue = /^\?[\w.%-]+=[\w.~%+/-]+(?:&[\w.%-]+=[\w.~%+/-]+)*(?=$|[\s,;)"'])/;
const httpStatus = /^[ \t]+(?:returned[ \t]+)?(?:HTTP[ \t]+)?([1-5]\d{2})(?=$|[\s,;)"'])/i;
const productName = /(?:^|[\s("'])(?:Node|Next|Vue|Nuxt|Express)\.js$/;
const version = /^[ \t]+v?\d+(?:\.\d+)*(?=$|[\s,;)"'])/i;

function isWebStatus(text: string, end: number, tail: string) {
  const code = httpStatus.exec(tail)?.[1];
  // Node also names the unused 418 and the unregistered 509.
  if (!code || code === '418' || code === '509' || !STATUS_CODES[Number(code)]) return false;
  // Only scan back after matching whitespace, so these walks never overlap.
  let start = end;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  const target = text.slice(start, end);
  if (projectRoot.test(target) || fileSystemRoot.test(target)) return false;
  // Keep class-like names such as Foo.js 200 ambiguous.
  return (
    /^(?:https?:\/\/[\w.:-]+)?\/[\w./%-]+$/i.test(target) ||
    /^[a-z\d_-][\w.-]*\.(?:js|html)$/.test(target)
  );
}

function hasUnreadableCitation(text: string, parsed: Set<number>) {
  for (const match of text.matchAll(/\.[a-z\d]+\b(?!\.[a-z])/gi)) {
    if (parsed.has(match.index)) continue;
    const extension = match[0];
    if (!sourceFile.test(extension) && !unsupportedSource.test(extension)) continue;
    const end = match.index + extension.length;
    // A cut window cannot prove the end of a query, status or version.
    // One character past the window shows whether a token ends at its edge.
    const limit = end + CITATION_WINDOW + 1;
    const tail = text.slice(end, limit) + (limit < text.length ? '\0' : '');
    if (!/\d/.test(tail) || queryValue.test(tail) || isWebStatus(text, end, tail)) continue;
    if (version.test(tail) && productName.test(text.slice(Math.max(0, end - CITATION_WINDOW), end)))
      continue;
    return true;
  }
  return false;
}

function projectFrames(text: string, source: 'tester' | 'sample') {
  const frames = new Set<string>();
  const parsed = source === 'tester' ? new Set<number>() : undefined;
  for (const { file, line, valid, splitPath, extensionAt } of frameLocations(text)) {
    const frame = projectFrame(file, line, valid, splitPath);
    if (frame === null && source === 'tester') return [];
    parsed?.add(extensionAt);
    if (frame) frames.add(frame);
  }
  if (parsed && hasUnreadableCitation(text, parsed)) return [];
  return [...frames];
}

export function testerFrame(text: string) {
  return projectFrames(text, 'tester').map(digest);
}

// Volatile values become placeholders, not nothing: `user '<id>' not found` must stay apart
// from `user '' not found`.
function normalized(text: string) {
  return text
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/gi, '<ts>')
    .replace(/\b(?:[a-f\d]{16,}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\b/gi, '<id>')
    .replace(/\s+/g, ' ')
    .trim();
}

function rootedPage(probe: Probe, projectDir?: string) {
  const replaceRoot = (value: string) =>
    projectDir ? value.replaceAll(projectDir + '/', '<root>/') : value;
  // The comparison probe replaces the bare root in the body (`browser-probe-connect.js`), so a
  // root printed without a trailing slash must read the same on the original page.
  return {
    pageTitle: replaceRoot(probe.pageTitle ?? ''),
    bodyText: projectDir
      ? (probe.bodyText ?? '').replaceAll(projectDir, '<root>')
      : (probe.bodyText ?? ''),
  };
}

function pageDigest(title: string, normalizedBody: string) {
  return digest(normalized(title) + '\n' + normalizedBody);
}

// The scripted tab slices before replacing the root. Keep the aligned length
// before normalization so the fresh tab can hash the same complete tokens.
export function observedPage(
  probe: Probe & { bodyTextLimit?: number },
  projectDir?: string,
): BrowserObservation['page'] {
  const { bodyText, bodyTextLimit } = probe;
  if (
    !bodyText ||
    !bodyTextLimit ||
    !Number.isSafeInteger(bodyTextLimit) ||
    bodyText.length > bodyTextLimit
  )
    return;
  const cut = bodyText.length === bodyTextLimit;
  if (cut && projectDir) {
    // Dropping a split path as a partial token would hide a failed root substitution.
    for (let i = 1; i <= projectDir.length; i++) {
      if (bodyText.endsWith(projectDir.slice(0, i))) return;
    }
  }
  const rooted = rootedPage(probe, projectDir);
  const text = cut ? rooted.bodyText.replace(/(?<!\S)\S+$/, '') : rooted.bodyText;
  if (!text.trim()) return;
  return { digest: pageDigest(rooted.pageTitle, normalized(text)), length: text.length, cut };
}

function confirmsPage(page: BrowserObservation['page'], sample: Probe | null) {
  if (!page || !sample?.bodyText) return false;
  const { length, cut } = page;
  const body = sample.bodyText;
  if (body.length < length || (!cut && body.length !== length)) return false;
  const prefix = body.slice(0, length);
  // A cut observation already ends at the whitespace before its partial token.
  if (cut && !/\s$/.test(prefix)) return false;
  return pageDigest(sample.pageTitle ?? '', normalized(prefix)) === page.digest;
}

function diagnosticsFor(probe: Probe, projectDir?: string, limit = COMPARISON_BODY_BYTES) {
  const { bodyText, pageTitle } = rootedPage(probe, projectDir);
  if (Buffer.byteLength(bodyText) >= limit)
    return { identifier: undefined, signature: null, frames: [] };
  const text = normalized(bodyText);
  const frames = projectFrames(bodyText, 'sample');
  // A generic HTTP error template or identical empty response proves nothing.
  const python = pythonFrame.exec(text);
  const identifier =
    exception.exec(text)?.[0] ??
    (fatal.test(text) ? text.match(fatalName)?.[0] : undefined) ??
    text.match(location)?.[0] ??
    (python ? path.basename(python[1]!) + ':' + python[2] : undefined) ??
    (frames[0] && path.basename(frames[0]));
  return {
    identifier,
    signature: identifier ? pageDigest(pageTitle, text) : null,
    frames: frames.map(digest),
  };
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function errorSignature(probe: Probe, projectDir?: string, limit = COMPARISON_BODY_BYTES) {
  return diagnosticsFor(probe, projectDir, limit).signature;
}

export function errorIdentifier(probe: Probe, projectDir?: string) {
  const { identifier } = diagnosticsFor(probe, projectDir);
  return identifier ? digest(identifier.toLowerCase()) : null;
}

// Keep the raw identifier out of detect output. Compare the same tokens in
// the task, including when a later acceptance criterion names the failure.
export function taskNamesFailure(text: string, url: string, identifier: string, diagnostics = '') {
  const page = URL.parse(url);
  if (!page) return false;
  const route = page.pathname.replace(/\/$/, '') || '/';
  // The condensed spec includes a link to the full artifact on disk.
  text = text.replace(/(?<![\w./-])\/haive\/workdir\/\.haive\/[^\s`"'<>)]*/g, ' ');
  const paths = new Set([route]);
  try {
    paths.add(decodeURIComponent(route));
  } catch {
    // replayUrl independently refuses malformed encodings.
  }
  // A period can end a sentence, but it can also start a filename or extension.
  const endsRoute = (end: number) => {
    if (route !== '/' && text[end] === '/') end++;
    return /^\.?(?:$|[\s?#,;:!`*"'’”)\]}>])/.test(text.slice(end));
  };
  // Only an explicit request or URL can name the root. A slash in prose cannot.
  for (const prefix of text.matchAll(
    /\b(?:GET|HEAD)\**[ \t]+[`*]*|\bhttps?:\/\/[^\s/?#`*"'<>]+/gi,
  )) {
    const start = prefix.index + prefix[0].length;
    if (route === '/' && prefix[0].includes('://') && endsRoute(start)) return true;
    for (const candidate of paths) {
      if (text.startsWith(candidate, start) && endsRoute(start + candidate.length)) return true;
    }
  }
  if (route !== '/') {
    for (const candidate of paths) {
      for (let i = text.indexOf(candidate); i >= 0; i = text.indexOf(candidate, i + 1)) {
        if (i && !/[\s(`*"'\[<:=]/.test(text[i - 1]!)) continue;
        if (endsRoute(i + candidate.length)) return true;
      }
    }
  }
  const identifiers = new Set(failureIdentifiers(diagnostics));
  identifiers.add(identifier);
  for (const token of failureIdentifiers(text)) {
    if (identifiers.has(token)) return true;
  }
  return false;
}

type Sample = Probe & {
  identifier: string | null;
  signature: string | null;
  healthy: boolean;
  frames?: string[];
};
type Read = () => Promise<Sample | null>;
type Request = {
  taskText: string;
  url: string;
  status: number;
  identifier: string;
  page?: BrowserObservation['page'];
  testerCitations?: string[];
  citation?: string;
  /** The tester's report names an exception, so its identifier must agree as well as a frame. */
  citesException?: boolean;
};
type Decision = { kind: 'reproduced' } | { kind: 'healthy' } | ReturnType<typeof inconclusive>;

export async function comparePairs(
  expected: Request,
  task: Read,
  boot: (use: (base: Read) => Promise<Decision>) => Promise<Decision>,
): Promise<Decision> {
  const citations = !expected.page ? expected.testerCitations : undefined;
  if (citations && !citations.length) return inconclusive('original failure not confirmed');
  const first = await task();
  if (!citations && !confirmsPage(expected.page, first))
    return inconclusive('original failure not confirmed');
  const direct = (s: Sample | null) => s?.comparison === 1 && s.finalUrl === expected.url;
  const confirmsCitations = (s: Sample) => {
    if (!citations) return true;
    const sampled = new Set(s.frames);
    return citations.every((frame) => sampled.has(frame));
  };
  const matches = (s: Sample | null) =>
    direct(s) &&
    !!s &&
    !s.healthy &&
    s.httpStatus === expected.status &&
    confirmsCitations(s) &&
    !!s.signature &&
    s.signature === first?.signature;
  if (
    !matches(first) ||
    !first?.identifier ||
    ((!citations || expected.citesException) && first.identifier !== expected.identifier)
  )
    return inconclusive('task probe unavailable or original failure not confirmed');
  if (
    taskNamesFailure(
      expected.taskText,
      expected.url,
      first.identifier,
      [first.pageTitle, first.bodyText].join('\n'),
    )
  )
    return inconclusive('the task may be meant to fix this failure');
  return boot(async (base) => {
    const a = await base();
    const second = await task();
    const b = await base();
    if (!matches(second)) return inconclusive('task responses disagree');
    if (matches(a) && matches(b)) return { kind: 'reproduced' };
    if (direct(a) && direct(b) && a?.healthy && b?.healthy && a.httpStatus === b.httpStatus)
      return { kind: 'healthy' };
    return inconclusive('base responses differ or lack comparable evidence');
  });
}

function receiverFailure(stderr: string) {
  if (/\bEEXIST\b/.test(stderr)) return 'already_exists';
  if (/\b(?:EACCES|EPERM|EROFS)\b/.test(stderr)) return 'permission_denied';
  if (/\b(?:ENOSPC|EDQUOT)\b/.test(stderr)) return 'storage_full';
  if (/\bENOENT\b/.test(stderr)) return 'missing_path';
  if (/Replay receiver failed/.test(stderr)) return 'tree_rejected';
  return 'other';
}

// Diagnostic fields live only until the 08a log boundary.
export type ReplayOutcome =
  | { kind: 'skipped'; reason: string }
  | (ReplayResult & {
      errorClass?: string;
      receiverExitCode?: number | null;
      receiverReason?: ReturnType<typeof receiverFailure>;
    });

export const DDEV_REPLAY_SKIP = {
  kind: 'skipped',
  reason: 'base replay is not available for DDEV projects yet',
} as const;

export async function withReplayDeadline(
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<ReplayOutcome>,
  ms = REPLAY_MS,
): Promise<ReplayOutcome> {
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), ms);
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(combined.reason);
  combined.addEventListener('abort', stop, { once: true });
  try {
    combined.throwIfAborted();
    return await Promise.race([run(combined), aborted.promise]);
  } catch (error) {
    if (error instanceof StepSupersededError) throw error;
    if (signal.aborted)
      throw signal.reason instanceof StepSupersededError ? signal.reason : new TaskCancelledError();
    const failed = (reason: string): ReplayOutcome => ({
      ...inconclusive(reason),
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
      ...(error instanceof ReplayTransferError
        ? {
            receiverExitCode: error.exitCode,
            receiverReason: receiverFailure(error.receiverStderr),
          }
        : {}),
    });
    if (deadline.signal.aborted) return failed('base replay deadline exceeded');
    if (error instanceof TaskCancelledError) throw error;
    if (error instanceof ReplayUnavailable) return failed(error.message);
    if (error instanceof CommittedSnapshotError)
      return failed('base export refused: ' + (error.refusal?.code ?? 'symlink or submodule'));
    return failed('base unavailable, boot failed or probe incompatible');
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', stop);
  }
}

type ReplayInput = Request & { isErrorPage: (probe: Probe) => boolean };

export async function resolveBase(ctx: StepContext, workspace: string, signal: AbortSignal) {
  const base = await loadTaskForkBase(ctx.db, ctx.taskId);
  const rel = path.relative(ctx.repoPath, workspace);
  if (!base || !rel || rel.startsWith('..'))
    throw new ReplayUnavailable('task fork base unavailable');
  const held = await openDirNoFollow(ctx.repoPath, rel);
  try {
    const cwd = '/proc/self/fd/' + held.fd;
    const sha = await resolveForkPoint(cwd, base, { signal });
    if (!sha) throw new ReplayUnavailable('task fork point unavailable');
    // A complete content and mode stamp is needed only for crash redelivery.
    // A missing stamp never authorizes reuse.
    const snapshot = await readValidationSnapshot(
      {
        ...ctx,
        throwIfCancelled: () => {
          signal.throwIfAborted();
          ctx.throwIfCancelled();
        },
      },
      {
        requireComplete: true,
        held: { cwd, workspace, anchor: ctx.repoPath, prefix: rel + '/', base: sha, signal },
      },
    );
    return { baseSha: sha, treeDigest: validationSnapshotDigest(snapshot).sha256 };
  } finally {
    await held.close();
  }
}

export async function replayFailure(
  ctx: StepContext,
  input: ReplayInput,
  claim: (attempt: string, signal: AbortSignal) => Promise<ReplayClaim | null>,
  previous?: Reproduction,
  timeoutMs = REPLAY_MS,
): Promise<ReplayOutcome> {
  const expires = Date.now() + timeoutMs;
  let runner: Promise<Decision> | undefined;
  try {
    return await withReplayDeadline(
      ctx.signal,
      async (signal) => {
        const spec = await classifyRuntime({ ...ctx, strictConfigRead: true });
        if (spec.mode === 'ddev') return DDEV_REPLAY_SKIP;
        if (taskNamesFailure(input.taskText, input.url, input.identifier, input.citation))
          return inconclusive('the task may be meant to fix this failure');
        // Redelivery can reuse a finished match without taking another sample.
        if (!input.page && !input.testerCitations?.length)
          return inconclusive('original failure not confirmed');
        const { repoSubpath, workspace, port } = spec;
        if (spec.mode !== 'app-runner' || !repoSubpath || !workspace || !port || !spec.bootCommand)
          return inconclusive('recorded app launch unavailable');
        const origin = 'http://localhost:' + port;
        const url = replayUrl(input.url, origin, origin, 'GET');
        if (!url) return inconclusive('request is not a safe same-origin GET');
        const reuse = async (match: Reproduction) => {
          const current = await resolveBase(ctx, workspace, signal);
          return current.treeDigest &&
            current.treeDigest === match.treeDigest &&
            match.baseSha === current.baseSha &&
            match.httpStatus === input.status
            ? match
            : inconclusive('previous attempt no longer matches');
        };
        if (previous) return reuse(previous);
        const { primary, image } = await pinPrimary(
          appRunnerHandleForTask(ctx.taskId, repoSubpath),
          signal,
        );
        const probe =
          (handle: AppRunnerHandle): Read =>
          async () => {
            signal.throwIfAborted();
            const result = await appRunnerExec(handle, comparisonCommand(url, handle.projectDir), {
              timeoutMs: 60000,
            });
            if (result.exitCode !== 0) return null;
            const page = extractReport(result.output);
            if (
              page?.directGet !== true ||
              typeof page.bodyText !== 'string' ||
              !Number.isInteger(page.httpStatus) ||
              !page.httpStatus ||
              page.httpStatus < 200 ||
              (page.httpStatus >= 300 && page.httpStatus < 400) ||
              page.httpStatus > 599
            )
              return null;
            const rooted = rootedPage(page, handle.projectDir);
            const { identifier, signature, frames } = diagnosticsFor(rooted);
            return {
              ...page,
              ...rooted,
              identifier: identifier ? digest(identifier.toLowerCase()) : null,
              signature,
              frames,
              healthy: page.httpStatus < 300 && !input.isErrorPage(page),
            };
          };
        const matched: Partial<Reproduction> = {};
        const result = await comparePairs({ ...input, url }, probe(primary), async (use) => {
          // The fresh page can name a task target absent from the tester's report.
          // Wait for both checks before committing the one claim for this START.
          signal.throwIfAborted();
          const base = await resolveBase(ctx, workspace, signal);
          // Admission needs a unique name, but a refusal must leave the START available.
          const attempt = randomBytes(4).toString('hex');
          runner = withBaseRunner<Decision>(
            {
              taskId: ctx.taskId,
              attempt,
              expires,
              image,
              signal,
              beforeCreate: async (live) => {
                const acquired = await claim(attempt, live);
                if (!acquired) return inconclusive('base replay already claimed');
                // Admission may have waited while the task tree changed.
                if (acquired.previous) {
                  Object.assign(matched, acquired.previous);
                  return reuse(acquired.previous);
                }
                Object.assign(matched, base);
                return undefined;
              },
            },
            async (handle) => {
              await populateReplay(handle, base.baseSha, {
                repositoryRoot: ctx.repoPath,
                scope: {
                  taskId: ctx.taskId,
                  userId: ctx.userId,
                  repositoryId: repoSubpath.split('/')[1]!,
                },
              });
              const launched = await launchRecordedApp(
                {
                  taskId: ctx.taskId,
                  logger: ctx.logger,
                  signal: handle.signal,
                  throwIfCancelled: ctx.throwIfCancelled,
                },
                handle,
                spec,
                { anyStatus: true, fresh: true },
              );
              if (!launched.answered) return inconclusive('base app did not start');
              const desktop = await appRunnerExec(handle, 'start-browser-desktop.sh', {
                timeoutMs: 60000,
              });
              if (desktop.exitCode !== 0) return inconclusive('base desktop failed');
              return use(probe(handle));
            },
          );
          return runner;
        });
        if (result.kind === 'healthy' || result.kind === 'inconclusive') return result;
        if (!matched.baseSha) return inconclusive('missing base');
        return {
          kind: 'reproduced',
          baseSha: matched.baseSha,
          treeDigest: matched.treeDigest ?? null,
          httpStatus: input.status,
        };
      },
      timeoutMs,
    );
  } finally {
    // A deadline ends sampling immediately. Await the separate, bounded teardown
    // before publishing completion or letting Stop leave this pass.
    await runner?.catch(() => {});
  }
}
