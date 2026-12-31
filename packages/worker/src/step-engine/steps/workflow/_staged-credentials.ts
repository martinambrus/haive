import type { StatusSummaryItem } from '@haive/shared';
import {
  scanTextForCredentials,
  type CredentialCandidate,
} from '../onboarding/_credential-scan.js';
import { gitRun, GIT_TIMED_OUT, type GitRunResult } from '../../../repo/git-exec.js';
import { STORED_OBJECTS_GIT_ENV } from '../../../repo/stored-objects.js';
import { TaskCancelledError } from '../../step-definition.js';
import { StepSupersededError } from '../../step-ownership.js';
import { withStagedIndex } from './_gitlink-registration.js';
import { attentionPath, truncateAttentionPath } from './_gate-attention.js';

export const STAGED_SCAN_LIMITS = {
  maxFiles: 500,
  maxHits: 100,
  perFileBytes: 512 * 1024,
  totalBytes: 8 * 1024 * 1024,
  inventoryBytes: 2 * 1024 * 1024,
  binaryProbeBytes: 64 * 1024,
  maxBinaryProbes: 200,
  timeoutMs: 20_000,
};
type Limits = typeof STAGED_SCAN_LIMITS;
type Reason =
  | 'binary'
  | 'oversized'
  | 'unreadable'
  | 'file limit'
  | 'byte limit'
  | 'time limit'
  | 'hit limit'
  | 'binary probe limit'
  | 'task base unavailable';
export interface StagedCredentialScan {
  hits: CredentialCandidate[];
  omitted: number;
  files: number;
  incomplete: Reason[];
  /** `-` records left unread at the probe cap; absent when none. */
  unprobed?: number;
  limits: Limits;
}
interface Options {
  /** Scoped commits supply the exact literal pathspecs they staged. */
  pathspecs?: readonly string[];
  /** Allow fork-point resolution to spend the same deadline as staging and patch reads. */
  deadline?: number;
  /** Frozen fork point shared with the path inventory; null explicitly discloses staged-only fallback. */
  base?: string | null;
  run?: typeof gitRun;
  env?: Record<string, string>;
  limits?: Partial<Limits>;
  signal?: AbortSignal;
}
const empty = (limits: Limits): StagedCredentialScan => ({
  hits: [],
  omitted: 0,
  files: 0,
  incomplete: [],
  limits,
});
const diffArgs = [
  'diff',
  '--cached',
  '--text',
  '--no-renames',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=none',
  '--inter-hunk-context=0',
];
const decode = (text: string): string =>
  new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'latin1'));
// True when any hunk header of a unified patch declares at least one new-side line.
const addsLines = (patch: string): boolean =>
  patch.split('\n').some((source) => {
    const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,(\d+))? @@/.exec(source);
    return hunk !== null && Number(hunk[1] ?? 1) > 0;
  });

function checkCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof StepSupersededError) throw signal.reason;
  throw new TaskCancelledError();
}

function rethrowControl(error: unknown, signal?: AbortSignal): void {
  if (error instanceof TaskCancelledError || error instanceof StepSupersededError) throw error;
  checkCancelled(signal);
}

function readFailure(result: GitRunResult): Reason {
  return result.code === GIT_TIMED_OUT
    ? 'time limit'
    : result.noExit === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ? 'byte limit'
      : 'unreadable';
}

/** Read only added lines from the index. Neither patches, git errors nor matched values leave this function. */
export async function scanStagedCredentials(
  workspace: string,
  options: Options = {},
): Promise<StagedCredentialScan> {
  const limits = { ...STAGED_SCAN_LIMITS, ...options.limits };
  const scan = empty(limits);
  const reason = (why: Reason) => {
    if (!scan.incomplete.includes(why)) scan.incomplete.push(why);
  };
  const deadline = options.deadline ?? Date.now() + limits.timeoutMs;
  if (options.base === null) reason('task base unavailable');
  const args = [...diffArgs, ...(options.base ? [options.base] : [])];
  const run = options.run ?? gitRun;
  let bytes = 0;
  try {
    checkCancelled(options.signal);
    // A deletion adds no lines, and a deleted binary would take a probe slot.
    const listArgs = [...args, '--diff-filter=d', '--numstat', '-z'];
    if (options.pathspecs) {
      if (!options.pathspecs.length) return scan;
      listArgs.push('--', ...options.pathspecs);
    }
    const env = { ...STORED_OBJECTS_GIT_ENV, ...options.env };
    const listing = await run(workspace, listArgs, env, {
      maxBuffer: limits.inventoryBytes,
      encoding: 'latin1',
      timeout: Math.max(1, deadline - Date.now()),
      signal: options.signal,
    });
    checkCancelled(options.signal);
    if (listing.code !== 0) {
      reason(readFailure(listing));
      return scan;
    }
    if (!listing.stdout.endsWith('\0') && listing.stdout !== '') {
      reason('unreadable');
      return scan;
    }
    let candidates = 0;
    let probes = 0;
    for (const record of listing.stdout.split('\0')) {
      if (!record) continue;
      checkCancelled(options.signal);
      if (Date.now() >= deadline) {
        reason('time limit');
        break;
      }
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
      if (!match) {
        reason('unreadable');
        continue;
      }
      // Bad bytes in one pathname, header or body must not hide later files.
      try {
        const file = decode(match[3]!);
        // Git's numstat can still say '-' under -diff attributes even with --text.
        // Probe those records cheaply before charging the text scan's budgets.
        const binaryStat = match[1] === '-';
        // A deletion or a mode-only edit adds no lines to scan.
        if (Number(match[1]) === 0) continue;
        if (!binaryStat && candidates >= limits.maxFiles) {
          reason('file limit');
          break;
        }
        if (!binaryStat && bytes >= limits.totalBytes) {
          reason('byte limit');
          break;
        }
        // Each probe is one git spawn: unbounded, binaries spend the deadline the text files need.
        if (binaryStat) {
          if (probes >= limits.maxBinaryProbes) {
            scan.unprobed = (scan.unprobed ?? 0) + 1;
            reason('binary probe limit');
            continue;
          }
          probes++;
        }
        const cap = Math.min(
          limits.perFileBytes,
          binaryStat ? limits.binaryProbeBytes : limits.totalBytes - bytes,
        );
        const patch = await run(
          workspace,
          [...args, '--unified=0', '--', `:(top,literal)${file}`],
          env,
          {
            maxBuffer: cap,
            encoding: 'latin1',
            timeout: Math.max(1, deadline - Date.now()),
            signal: options.signal,
          },
        );
        checkCancelled(options.signal);
        const patchBytes = Buffer.byteLength(patch.stdout, 'latin1');
        if (
          binaryStat &&
          (patch.stdout.includes('\0') ||
            patch.noExit === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
            patchBytes > cap)
        ) {
          reason('binary');
          continue;
        }
        // A forced-text deletion under -diff/binary attributes adds no lines: clean, and free.
        if (binaryStat && patch.code === 0 && !addsLines(patch.stdout)) continue;
        if (candidates >= limits.maxFiles) {
          reason('file limit');
          break;
        }
        if (bytes + patchBytes > limits.totalBytes) {
          reason('byte limit');
          break;
        }
        candidates++;
        bytes += patchBytes;
        if (patch.code !== 0) {
          reason(
            patch.noExit === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
              ? cap < limits.perFileBytes
                ? 'byte limit'
                : 'oversized'
              : readFailure(patch),
          );
          continue;
        }
        if (patchBytes > cap) {
          reason('oversized');
          continue;
        }
        if (patch.stdout.includes('\0')) {
          reason('binary');
          continue;
        }
        const text = decode(patch.stdout);
        let line = 0;
        let remaining = 0;
        let added = 0;
        for (const source of text.split('\n')) {
          const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(source);
          if (hunk) {
            line = Number(hunk[1]);
            remaining = Number(hunk[2] ?? 1);
            continue;
          }
          if (remaining === 0) continue;
          if (source.startsWith('+')) {
            added++;
            // Existing scanner precedence and placeholder rules; retain location and fixed kind only.
            const hit = scanTextForCredentials(file, source.slice(1))[0];
            if (hit) {
              if (scan.hits.length < limits.maxHits)
                scan.hits.push({
                  file: truncateAttentionPath(file),
                  line,
                  kind: hit.kind,
                });
              else {
                scan.omitted++;
                reason('hit limit');
              }
            }
          }
          if (source.startsWith('+') || source.startsWith(' ')) {
            line++;
            remaining--;
          }
        }
        if (!binaryStat && added !== Number(match[1])) reason('unreadable');
        scan.files++;
      } catch (error) {
        rethrowControl(error, options.signal);
        reason('unreadable');
      }
    }
  } catch (error) {
    rethrowControl(error, options.signal);
    reason('unreadable');
  }
  return scan;
}

/** The same git add as apply, on a scratch index. Includes unstaged/untracked work without touching the real index. */
export async function previewStagedCredentials(
  workspace: string,
  excluded: string[],
  options: Options = {},
): Promise<StagedCredentialScan> {
  const limits = { ...STAGED_SCAN_LIMITS, ...options.limits };
  const deadline = options.deadline ?? Date.now() + limits.timeoutMs;
  let failure: Reason = 'unreadable';
  const run: typeof gitRun = async (cwd, args, env, io) => {
    checkCancelled(options.signal);
    if (Date.now() >= deadline) return Promise.resolve({ code: 124, stdout: '', stderr: '' });
    const result = await (options.run ?? gitRun)(cwd, args, env, {
      ...io,
      timeout: Math.max(1, Math.min(io?.timeout ?? limits.timeoutMs, deadline - Date.now())),
      signal: options.signal,
    });
    checkCancelled(options.signal);
    if (result.code !== 0) failure = readFailure(result);
    return result;
  };
  try {
    return await withStagedIndex(
      workspace,
      excluded,
      (env) => scanStagedCredentials(workspace, { ...options, run, env, limits }),
      run,
    );
  } catch (error) {
    rethrowControl(error, options.signal);
    return { ...empty(limits), incomplete: [Date.now() >= deadline ? 'time limit' : failure] };
  }
}

const unprobedLine = (count: number): string =>
  `${count} files git reported as binary were not probed.`;

export function stagedCredentialsRow(
  scan: StagedCredentialScan | undefined,
): StatusSummaryItem | null {
  if (!scan || (!scan.hits.length && !scan.incomplete.length && !scan.omitted)) return null;
  const hits = scan.hits.slice(0, STAGED_SCAN_LIMITS.maxHits);
  const omitted = scan.omitted + scan.hits.length - hits.length;
  return {
    label: 'Staged credentials',
    status: 'warn',
    statusLabel: scan.incomplete.length ? 'INCOMPLETE' : 'ATTENTION',
    detail:
      'Attention only; credential candidates do not block committing. Values are fully withheld.',
    body: [
      'Candidates in task added lines through the staged preview (including task commits when the fork point is available). Review each location; pattern matches are not verdicts.',
      ...(scan.incomplete.includes('task base unavailable')
        ? [
            'The task fork point is unavailable; only staged added lines were scanned. Committed task changes may be missing.',
          ]
        : []),
      ...hits.map(
        (hit) =>
          `- ${attentionPath(hit.file)} — line ${hit.line}: ${hit.kind}; value fully withheld.`,
      ),
      ...(omitted ? [`${omitted} more candidates omitted.`] : []),
      ...(scan.unprobed ? [unprobedLine(scan.unprobed)] : []),
      ...(scan.incomplete.length
        ? [
            `Scan incomplete: ${scan.incomplete.join(', ')}. Unscanned content may contain credentials.`,
          ]
        : []),
      `Limits: ${scan.limits.maxFiles} changed files; ${scan.limits.perFileBytes} bytes per patch; ${scan.limits.totalBytes} patch bytes total; ${scan.limits.inventoryBytes} inventory bytes; ${scan.limits.binaryProbeBytes ?? STAGED_SCAN_LIMITS.binaryProbeBytes} bytes per binary probe; ${scan.limits.maxBinaryProbes === undefined ? '' : `${scan.limits.maxBinaryProbes} binary probes; `}${scan.limits.maxHits} candidates; ${scan.limits.timeoutMs} ms including staging preview.`,
      'The actual staged index is scanned again immediately before commit; later hits or incomplete coverage are recorded as step warnings.',
    ].join('\n\n'),
    defaultOpen: true,
  };
}

/** warning_message renders as markdown: one paragraph per note, a list item per candidate, and each
 *  path in a code span. */
export function stagedCredentialsWarning(scan: StagedCredentialScan): string | null {
  if (!stagedCredentialsRow(scan)) return null;
  const hits = scan.hits.slice(0, STAGED_SCAN_LIMITS.maxHits);
  const omitted = scan.omitted + scan.hits.length - hits.length;
  const items = hits.map(
    (hit) => `- ${attentionPath(hit.file)}: line ${hit.line}, ${hit.kind}; value fully withheld.`,
  );
  return [
    `Staged credentials: ${scan.incomplete.length ? 'INCOMPLETE' : 'ATTENTION'}. Values fully withheld.`,
    ...(items.length ? [items.join('\n')] : []),
    ...(omitted ? [`${omitted} more candidates omitted.`] : []),
    ...(scan.unprobed ? [unprobedLine(scan.unprobed)] : []),
    ...(scan.incomplete.length
      ? [
          `Scan incomplete: ${scan.incomplete.join(', ')}. Unscanned content may contain credentials.`,
        ]
      : []),
    ...(scan.incomplete.includes('task base unavailable')
      ? ['Only staged added lines were scanned; committed task changes may be missing.']
      : []),
  ].join('\n\n');
}
