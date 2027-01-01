import { toolingDisplayJson } from '@haive/shared/tooling-context';
import { code } from '../step-engine/markdown-literal.js';
import { ToolOutputError } from '../tool-output-error.js';

export class GitPreviewIndexError extends ToolOutputError {}

/** The scope holds assume-unchanged or skip-worktree entries whose staged bytes the diff cannot show. */
export class GitPreviewHiddenEntriesError extends GitPreviewIndexError {
  constructor(readonly paths: string[]) {
    super(
      [
        'Cannot preview or commit these paths. Git keeps their staged contents because they are marked assume-unchanged or skip-worktree.',
        ...paths.map((p) => '- ' + code(toolingDisplayJson(p))),
        'Clear the flags on each path with `git update-index --no-assume-unchanged -- PATH` and `git update-index --no-skip-worktree -- PATH`, then review the changes again.',
      ].join('\n'),
    );
  }
}

/** In ls-files -v, lowercase s means both flags are set. */
export function indexFlags(tag: string) {
  return { assumed: tag !== tag.toUpperCase(), skipped: tag.toUpperCase() === 'S' };
}

/** Git skips these worktree reads, so a commit would carry bytes the preview never showed. */
export function visiblePreviewPaths(tagged: string, scope?: ReadonlySet<string>): string[] {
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
  if (hidden.length) throw new GitPreviewHiddenEntriesError(hidden);
  return visible;
}
