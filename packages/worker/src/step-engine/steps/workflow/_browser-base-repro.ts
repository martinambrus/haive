import type { BrowserObservation } from './_browser-env-guard.js';
import { browserFrameKind } from './_dependency-policy.js';
import { extractReport } from './_browser-report.js';
import { createHash } from 'node:crypto';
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
import type { ReplayResult, Reproduction } from './_browser-base-claim.js';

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

// Target exclusion looks for basenames. Confirmation needs the whole token,
// including unsupported characters, so a suffix cannot stand in for a path.
function* frameLocations(text: string, confirmation = false) {
  const validEnd = (match: RegExpExecArray) =>
    !confirmation || !/^(?:[\w/-]|\.\d)/.test(text.slice(match.index + match[0].length));
  const pattern = confirmation
    ? /(?:^|[\s'"`*,;])([^\s'"`*,;]+?\.[a-z\d]+)\s*(?::(\d+)|\((?:line )?(\d+)\)|on line (\d+))/gi
    : /(?<![\w./-])((?:<root>\/)?[\w./-]+\.[a-z\d]+)\s*(?::(\d+)|\((?:line )?(\d+)\)|on line (\d+))/gi;
  for (const match of text.matchAll(pattern)) {
    if (!validEnd(match)) continue;
    // A stack trace can enclose a location in parentheses or brackets.
    const file = match[1]!.replace(/^\((?!.*\))|^\[(?!.*\])/, '');
    yield { file, line: (match[2] ?? match[3] ?? match[4])! };
  }
  for (const match of text.matchAll(new RegExp(pythonFrame.source, 'g')))
    if (validEnd(match)) yield { file: match[1]!, line: match[2]! };
}

const sourceFile =
  /\.(?:php\d?|phtml|inc|module|theme|install|py|[cm]?[jt]sx?|vue|svelte|rb|erb|ex|java|kt|go|rs|cs|c|cpp|h|twig)$/i;
const projectRoot =
  /^(?:<root>\/|\/haive\/workdir\/|\/var\/www\/html\/|\/repos\/[\w-]+\/[\w-]+\/(?:\.haive\/worktrees\/[\w.-]+\/)?|\.\/)/;

// Undefined is noise. Null means we cannot account for this possible source frame.
function projectFrame(file: string, line: string) {
  const number = Number(line);
  if (!Number.isSafeInteger(number) || number <= 0 || !sourceFile.test(file)) return;
  // A bare multi-label host can end in a source extension (mail.example.py:25).
  if (!file.includes('/') && !/^\+?[\w-]+\.[a-z\d]+$/i.test(file)) {
    if (/^[\w-]+(?:\.[\w-]+){2,}$/.test(file)) return;
    return null;
  }
  const relative = file.replace(projectRoot, '');
  const kind = browserFrameKind(relative);
  if (kind === 'installed') return;
  if (
    kind === 'ambiguous' ||
    !/^[\w./+()[\]-]+$/.test(relative) ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null;
  return relative + ':' + number;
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

export function testerFrame(text: string) {
  // Exclude URL authorities on both sides, even if the host resembles a filename.
  const source = text.replace(/(?<![\w./-])\/\/[^\s"'<>]+/g, ' ');
  const frames = new Set<string>();
  for (const { file, line } of frameLocations(source, true)) {
    const frame = projectFrame(file, line);
    if (frame === null) return [];
    if (frame) frames.add(frame);
  }
  return [...frames].map(digest);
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
  const frames = testerFrame(bodyText);
  // A generic HTTP error template or identical empty response proves nothing.
  const python = pythonFrame.exec(text);
  const identifier =
    exception.exec(text)?.[0] ??
    (fatal.test(text) ? text.match(fatalName)?.[0] : undefined) ??
    text.match(location)?.[0] ??
    (python ? path.basename(python[1]!) + ':' + python[2] : undefined);
  return { identifier, signature: identifier ? pageDigest(pageTitle, text) : null, frames };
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

// Diagnostic fields live only until the 08a log boundary.
export type ReplayOutcome = ReplayResult & { errorClass?: string; receiverStderr?: string };

export async function withReplayDeadline(
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<ReplayResult>,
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
    const failed = (reason: string) => ({
      ...inconclusive(reason),
      errorClass: error instanceof Error ? error.constructor.name : typeof error,
      ...(error instanceof ReplayTransferError ? { receiverStderr: error.receiverStderr } : {}),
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

export type ReplayInput =
  { ddevMode: true } | (Request & { ddevMode: false; isErrorPage: (probe: Probe) => boolean });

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
  attempt: string,
  previous?: Reproduction,
  timeoutMs = REPLAY_MS,
): Promise<ReplayOutcome> {
  const ddev = inconclusive('base replay is not available for DDEV projects yet');
  if (input.ddevMode) return ddev;
  // Redelivery can reuse a finished match without taking another sample.
  if (!input.page && !input.testerCitations?.length)
    return inconclusive('original failure not confirmed');
  const expires = Date.now() + timeoutMs;
  let runner: Promise<Decision> | undefined;
  try {
    return await withReplayDeadline(
      ctx.signal,
      async (signal) => {
        const spec = await classifyRuntime({ ...ctx, strictConfigRead: true });
        if (spec.mode === 'ddev') return ddev;
        const { repoSubpath, workspace, port } = spec;
        if (spec.mode !== 'app-runner' || !repoSubpath || !workspace || !port || !spec.bootCommand)
          return inconclusive('recorded app launch unavailable');
        const origin = 'http://localhost:' + port;
        const url = replayUrl(input.url, origin, origin, 'GET');
        if (!url) return inconclusive('request is not a safe same-origin GET');
        if (previous) {
          const current = await resolveBase(ctx, workspace, signal);
          return current.treeDigest &&
            current.treeDigest === previous.treeDigest &&
            previous.baseSha === current.baseSha &&
            previous.httpStatus === input.status
            ? previous
            : inconclusive('previous attempt no longer matches');
        }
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
          const base = await resolveBase(ctx, workspace, signal);
          Object.assign(matched, base);
          runner = withBaseRunner(
            { taskId: ctx.taskId, attempt, expires, image, signal },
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
