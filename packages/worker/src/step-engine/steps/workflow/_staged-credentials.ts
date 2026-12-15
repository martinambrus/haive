import type { StatusSummaryItem } from '@haive/shared';
import {
  scanTextForCredentials,
  type CredentialCandidate,
} from '../onboarding/_credential-scan.js';
import { gitRun } from '../../../repo/git-exec.js';
import { withStagedIndex } from './_gitlink-registration.js';
import { attentionPath } from './_gate-attention.js';

export const STAGED_SCAN_LIMITS = {
  maxFiles: 500,
  maxHits: 100,
  perFileBytes: 512 * 1024,
  totalBytes: 8 * 1024 * 1024,
  inventoryBytes: 2 * 1024 * 1024,
  timeoutMs: 20_000,
};
type Limits = typeof STAGED_SCAN_LIMITS;
type Reason =
  'binary' | 'oversized' | 'unreadable' | 'file limit' | 'byte limit' | 'time limit' | 'hit limit';
export interface StagedCredentialScan {
  hits: CredentialCandidate[];
  omitted: number;
  files: number;
  incomplete: Reason[];
  limits: Limits;
}
interface Options {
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
  '--no-renames',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=none',
  '--inter-hunk-context=0',
];
const decode = (text: string): string =>
  new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'latin1'));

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
  const deadline = Date.now() + limits.timeoutMs;
  const run = options.run ?? gitRun;
  let bytes = 0;
  try {
    const listing = await run(workspace, [...diffArgs, '--numstat', '-z'], options.env, {
      maxBuffer: limits.inventoryBytes,
      encoding: 'latin1',
      timeout: Math.max(1, deadline - Date.now()),
      signal: options.signal,
    });
    if (listing.code !== 0 || (!listing.stdout.endsWith('\0') && listing.stdout !== '')) {
      reason('unreadable');
      return scan;
    }
    let candidates = 0;
    for (const record of listing.stdout.split('\0')) {
      if (!record) continue;
      if (candidates++ >= limits.maxFiles) {
        reason('file limit');
        break;
      }
      if (Date.now() >= deadline || options.signal?.aborted) {
        reason('time limit');
        break;
      }
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
      if (!match) {
        reason('unreadable');
        continue;
      }
      const file = decode(match[3]!);
      if (match[1] === '-' || match[2] === '-') {
        reason('binary');
        continue;
      }
      // A deletion or a mode-only edit adds no lines to scan.
      if (Number(match[1]) === 0) continue;
      if (bytes >= limits.totalBytes) {
        reason('byte limit');
        break;
      }
      const cap = Math.min(limits.perFileBytes, limits.totalBytes - bytes);
      const patch = await run(
        workspace,
        [...diffArgs, '--unified=0', '--', `:(top,literal)${file}`],
        options.env,
        {
          maxBuffer: cap,
          encoding: 'latin1',
          timeout: Math.max(1, deadline - Date.now()),
          signal: options.signal,
        },
      );
      bytes += Buffer.byteLength(patch.stdout, 'latin1');
      if (patch.code !== 0) {
        reason(
          patch.noExit === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? cap < limits.perFileBytes
              ? 'byte limit'
              : 'oversized'
            : 'unreadable',
        );
        continue;
      }
      if (Buffer.byteLength(patch.stdout, 'latin1') > cap) {
        reason('oversized');
        continue;
      }
      const text = decode(patch.stdout);
      if (text.includes('\0')) {
        reason('binary');
        continue;
      }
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
                file: file.length > 500 ? `${file.slice(0, 500)}… [path truncated]` : file,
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
      if (added !== Number(match[1])) reason('unreadable');
      scan.files++;
    }
  } catch {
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
  const deadline = Date.now() + limits.timeoutMs;
  const run: typeof gitRun = (cwd, args, env, io) => {
    if (Date.now() >= deadline) return Promise.resolve({ code: 124, stdout: '', stderr: '' });
    return (options.run ?? gitRun)(cwd, args, env, {
      ...io,
      maxBuffer: Math.min(io?.maxBuffer ?? limits.inventoryBytes, limits.inventoryBytes),
      timeout: Math.max(1, Math.min(io?.timeout ?? limits.timeoutMs, deadline - Date.now())),
      signal: options.signal,
    });
  };
  try {
    return await withStagedIndex(
      workspace,
      excluded,
      (env) => scanStagedCredentials(workspace, { ...options, run, env, limits }),
      run,
    );
  } catch {
    return { ...empty(limits), incomplete: [Date.now() >= deadline ? 'time limit' : 'unreadable'] };
  }
}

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
      'Candidates in staged added lines (the form previews the same staging operation as Commit). Review each location; pattern matches are not verdicts.',
      ...hits.map(
        (hit) =>
          `- ${attentionPath(hit.file)} — line ${hit.line}: ${hit.kind}; value fully withheld.`,
      ),
      ...(omitted ? [`${omitted} more candidates omitted.`] : []),
      ...(scan.incomplete.length
        ? [
            `Scan incomplete: ${scan.incomplete.join(', ')}. Unscanned content may contain credentials.`,
          ]
        : []),
      `Limits: ${scan.limits.maxFiles} changed files; ${scan.limits.perFileBytes} bytes per patch; ${scan.limits.totalBytes} patch bytes total; ${scan.limits.inventoryBytes} inventory bytes; ${scan.limits.maxHits} candidates; ${scan.limits.timeoutMs} ms including staging preview.`,
      'Already parked forms remain frozen. The actual staged index is scanned again immediately before commit; later hits or incomplete coverage are recorded as step warnings.',
    ].join('\n\n'),
    defaultOpen: true,
  };
}
