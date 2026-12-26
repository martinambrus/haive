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

export function comparisonCommand(url: string, projectDir: string) {
  // An old script ignores extra arguments and would commandeer the human tab.
  return `grep -q HAIVE_COMPARE_V2 /opt/browser/browser-probe-connect.js && node /opt/browser/browser-probe-connect.js ${shellQuote(url)} --compare ${shellQuote(projectDir)}`;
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
  /\b(?:[\w.]+(?:Exception|Error)|E(?:CONNREFUSED|CONNRESET|ACCES|NOENT|ADDRINUSE|TIMEDOUT))\b|\bSQLSTATE\[\w+\]/;
const fatal = /\b(?:fatal|parse) error:\s+\S.{6,}/i;
const fatalName = /\b(?:fatal|parse) error\b/i;
const location = /\b[\w-]+\.[a-z\d]+\s*(?::\d+|\((?:line )?\d+\)|on line \d+)/i;
const pythonFrame = /\bFile "([^"]+)", line (\d+)/;
const diagnosticStart = /\b(?:error|exception|fatal)\b/i;
const MAX_FRAMES = 8;
// Matches browser-probe-connect.js. At the cap the last line may be incomplete.
const BODY_LIMIT = 4000;

// Keep directory and case when comparing citations. A different file with
// the same basename and line number cannot confirm the tester's failure.
function frameDigests(text: string) {
  const frames: string[] = [];
  const add = (file: string, line: string) =>
    frames.push(digest(file.replace(/^(?:<root>\/|\/haive\/workdir\/|\.\/)/, '') + ':' + line));
  for (const match of text.matchAll(
    /(?<![\w./-])((?:<root>\/)?[\w./-]+\.[a-z\d]+)\s*(?::(\d+)|\((?:line )?(\d+)\)|on line (\d+))/gi,
  ))
    add(match[1]!, (match[2] ?? match[3] ?? match[4])!);
  for (const match of text.matchAll(new RegExp(pythonFrame.source, 'g'))) add(match[1]!, match[2]!);
  return frames;
}

export function testerFrame(text: string) {
  // A named exception must still agree. Only a location used as the
  // identifier can be confirmed by a later frame.
  if (exception.test(text) || fatal.test(text)) return undefined;
  return frameDigests(text)[0];
}

function diagnosticsFor(probe: Probe, projectDir?: string) {
  const body = probe.bodyText ?? '';
  const lines = [probe.pageTitle, body].join('\n').split(/\r?\n/);
  if (body.length >= BODY_LIMIT) lines.pop();
  const diagnostics: string[] = [];
  let previous = '';
  const frames: string[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = (projectDir ? raw.replaceAll(projectDir + '/', '<root>/') : raw)
      .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/gi, '')
      .replace(/\b(?:[a-f\d]{16,}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    const inBlock = frames.length < MAX_FRAMES;
    frames.push(...frameDigests(line));
    // The tester may cite any complete frame. Only the first eight
    // contribute to the signature.
    if (!inBlock) continue;
    if (!diagnostics.length) {
      // The first frame can itself contain an error name. Preserve the
      // preceding body message even in that case, never an unrelated title.
      if (frames.length && previous) diagnostics.push(previous);
      if (!frames.length && !exception.test(line) && !diagnosticStart.test(line)) {
        if (index > 0) previous = line;
        continue;
      }
    }
    diagnostics.push(line);
  }
  // Exclude a trailing page footer, never a line between diagnostics.
  const last = diagnostics.at(-1) ?? '';
  if (
    /^footer\b/i.test(last) &&
    !frameDigests(last).length &&
    !diagnosticStart.test(last) &&
    !exception.test(last)
  )
    diagnostics.pop();
  const text = diagnostics.join('\n');
  // A generic HTTP error template or identical empty response proves nothing.
  const python = pythonFrame.exec(text);
  const identifier =
    exception.exec(text)?.[0] ??
    (fatal.test(text) ? text.match(fatalName)?.[0] : undefined) ??
    text.match(location)?.[0] ??
    (python ? path.basename(python[1]!) + ':' + python[2] : undefined);
  return { identifier, signature: identifier ? digest(text) : null, frames };
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function errorSignature(probe: Probe, projectDir?: string) {
  return diagnosticsFor(probe, projectDir).signature;
}

// Only this digest crosses from the default, scripted tab to the isolated probe.
export function errorIdentifier(probe: Probe, projectDir?: string) {
  const { identifier } = diagnosticsFor(probe, projectDir);
  return identifier ? digest(identifier.toLowerCase()) : null;
}

// Keep the raw identifier out of detect output. Compare the same tokens in
// the task, including when a later acceptance criterion names the failure.
export function taskNamesFailure(text: string, url: string, identifier: string) {
  const page = URL.parse(url);
  if (!page) return false;
  const route = page.pathname.replace(/\/$/, '') || '/';
  // The condensed spec includes a link to the full artifact on disk.
  text = text.replace(/\/haive\/workdir\/[^\s`"'<>)]*/g, ' ');
  const root = route === '/';
  if (root && /\b(?:GET|HEAD)[ \t]+\/(?=\s|$)/i.test(text)) return true;
  const paths = new Set([page.origin + route]);
  if (!root) {
    paths.add(route);
    try {
      paths.add(decodeURIComponent(route));
    } catch {
      // replayUrl independently refuses malformed encodings.
    }
  }
  for (const candidate of paths) {
    for (let i = text.indexOf(candidate); i >= 0; i = text.indexOf(candidate, i + 1)) {
      if (i && !/[\s(`"'\[<:=]/.test(text[i - 1]!)) continue;
      const after = text.slice(i + candidate.length);
      if (
        root
          ? /^(?:$|[\s?#,;:!`"')\]>]|\.(?:\s|$))/.test(after)
          : /^\/?(?:$|[\s?#.,;:!`"')\]>])/.test(after)
      )
        return true;
    }
  }
  for (const pattern of [exception, fatalName, location]) {
    for (const [token] of text.matchAll(new RegExp(pattern.source, 'gi'))) {
      if (digest(token.toLowerCase()) === identifier) return true;
    }
  }
  return false;
}

type Sample = {
  comparison?: number;
  finalUrl?: string;
  httpStatus?: number | null;
  identifier: string | null;
  signature: string | null;
  healthy: boolean;
  frames?: string[];
};
type Read = () => Promise<Sample | null>;
type Request = { url: string; status: number; identifier: string; testerCitation?: string };
type Decision = { kind: 'reproduced' } | { kind: 'healthy' } | ReturnType<typeof inconclusive>;

export async function comparePairs(
  expected: Request,
  task: Read,
  boot: (use: (base: Read) => Promise<Decision>) => Promise<Decision>,
): Promise<Decision> {
  const first = await task();
  const direct = (s: Sample | null) => s?.comparison === 1 && s.finalUrl === expected.url;
  const matches = (s: Sample | null) =>
    direct(s) &&
    !!s &&
    !s.healthy &&
    s.httpStatus === expected.status &&
    (!expected.testerCitation || s.frames?.includes(expected.testerCitation)) &&
    !!s.signature &&
    s.signature === first?.signature;
  if (
    !matches(first) ||
    !first?.identifier ||
    (!expected.testerCitation && first.identifier !== expected.identifier)
  )
    return inconclusive('task probe unavailable or original failure not confirmed');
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
              !Number.isInteger(page.httpStatus) ||
              !page.httpStatus ||
              page.httpStatus < 200 ||
              (page.httpStatus >= 300 && page.httpStatus < 400) ||
              page.httpStatus > 599
            )
              return null;
            const { identifier, signature, frames } = diagnosticsFor(page, handle.projectDir);
            return {
              ...page,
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
              if (!launched) return inconclusive('base app did not start');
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
