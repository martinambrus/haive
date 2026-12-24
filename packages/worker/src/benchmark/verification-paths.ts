import type { VerificationPlan } from './verify-plan.js';

const fold = (text: string) => text.normalize('NFC').toLowerCase();

/** Whether the supervisor lints this file: `.php`, or one of the unit's own extensions. */
export const isLintedFile = (path: string, extensions: readonly string[] = []): boolean =>
  ['.php', ...extensions].some((ext) => path.endsWith(ext));

/** Paths replaced or excluded when the materializer copies a candidate tree. */
export function droppedVerificationPath(
  plan: VerificationPlan,
): (rel: string, kind?: 'file' | 'directory') => boolean {
  const planned = new Set([...Object.keys(plan.restore), ...Object.keys(plan.hidden)].map(fold));
  const protectedDirs = plan.protectedDirs.map(fold);
  return (rel, kind = 'file') => {
    const folded = fold(rel);
    if (folded.split('/')[0] === 'vendor') return true;
    if (protectedDirs.some((dir) => folded === dir || folded.startsWith(`${dir}/`))) return true;
    for (let at = folded.indexOf('/'); at >= 0; at = folded.indexOf('/', at + 1))
      if (planned.has(folded.slice(0, at))) return true;
    return (
      planned.has(folded) ||
      (kind === 'file' && [...planned].some((target) => target.startsWith(`${folded}/`)))
    );
  };
}
