import path from 'node:path';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { safeErrorMessage, scrubErrorPaths } from '@haive/shared/logger';
import { redactGitText } from '@haive/shared/schemas';
import { gitRun, type GitRunResult } from './git-exec.js';
import { splitWorktreePath } from './worktree-paths.js';
import { shellQuote } from '../sandbox/shell-quote.js';
import { toolingDisplayJson } from '@haive/shared/tooling-context';
import { code } from '../step-engine/markdown-literal.js';
import { ToolOutputError } from '../tool-output-error.js';

// Keep control characters and bidi overrides out of the copyable Bash command.
function argument(value: string): string {
  if (/^[\w./+-]+$/.test(value)) return value;
  if (!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return shellQuote(value);
  return (
    "$'" +
    Array.from(Buffer.from(value), (b) => '\\x' + b.toString(16).padStart(2, '0')).join('') +
    "'"
  );
}

async function repairGit(workspace: string): Promise<string | null> {
  const tree = splitWorktreePath(workspace);
  if (!tree) return 'git';
  // The gitfile names a host path. Git may also have suffixed the admin name.
  const result = await gitRun(workspace, ['rev-parse', '--absolute-git-dir']);
  if (result.code !== 0) return null;
  const admin = path.relative(tree.anchor, result.stdout.replace(/\n$/, ''));
  if (path.dirname(admin) !== '.git/worktrees') return null;
  return 'git --git-dir=' + argument(admin) + ' --work-tree=' + argument(tree.rel);
}

/** Keep the diagnostic in the log only. Neither the form nor a receipt needs Git output. */
export function gitReadFailure({ code, noExit, stderr }: GitRunResult) {
  const safe = redactCredentialText(redactGitText(safeErrorMessage(stderr)));
  return { code, noExit, stderr: scrubErrorPaths(safe).trim().slice(0, 500) };
}

export class GitPreviewIndexError extends ToolOutputError {
  readonly failure?: ReturnType<typeof gitReadFailure>;
  constructor(message: string, result?: GitRunResult) {
    super(message);
    if (result) this.failure = gitReadFailure(result);
  }
}

const HIDDEN_PATH_LIMIT = 8;

/** The scope holds assume-unchanged or skip-worktree entries whose staged bytes the diff cannot show. */
export class GitPreviewHiddenEntriesError extends GitPreviewIndexError {
  constructor(
    readonly paths: string[],
    git: string | null = 'git',
    limit = HIDDEN_PATH_LIMIT,
  ) {
    const shown = paths.slice(0, limit);
    const more = paths.length - shown.length;
    const files = shown.map(argument).join(' ');
    super(
      [
        'Cannot preview or commit these paths. Git keeps their staged contents because they are marked assume-unchanged or skip-worktree.',
        ...shown.map((p) => '- ' + code(toolingDisplayJson(p))),
        ...(more ? [`- and ${more} more`] : []),
        '',
        ...(git
          ? [
              'In the repository Terminal, run both commands from the repository root to clear the flags.',
              code(git + ' update-index --no-assume-unchanged -- ' + files),
              code(git + ' update-index --no-skip-worktree -- ' + files),
              ...(more
                ? [
                    'This command lists all flagged paths in this worktree, including unrelated ones.',
                    code(git + " ls-files -v | grep '^[hSs]'"),
                    'Add the remaining affected paths to both commands above. Leave unrelated flags alone.',
                  ]
                : []),
            ]
          : [
              'Could not locate the worktree index. Check the linked worktree in the repository Terminal before retrying.',
            ]),
      ].join('\n'),
    );
  }
}

/** In ls-files -v, lowercase s means both flags are set. */
export function indexFlags(tag: string) {
  return { assumed: tag !== tag.toUpperCase(), skipped: tag.toUpperCase() === 'S' };
}

/** Git skips these worktree reads, so a commit would carry bytes the preview never showed. */
export async function visiblePreviewPaths(
  workspace: string,
  tagged: string,
  scope?: ReadonlySet<string>,
): Promise<string[]> {
  const hidden: string[] = [];
  const visible: string[] = [];
  for (const record of tagged.split('\0')) {
    if (!record) continue;
    const name = record.slice(2);
    if (scope && !scope.has(name)) continue;
    const { assumed, skipped } = indexFlags(record.charAt(0));
    if (assumed || skipped) hidden.push(name);
    else visible.push(name);
  }
  if (hidden.length) throw new GitPreviewHiddenEntriesError(hidden, await repairGit(workspace));
  return visible;
}
