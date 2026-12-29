import { fencedAgentBlock, safeTitle } from '../_untrusted-repo.js';
import { isListableName } from '../workflow/_impl-changes.js';
import type { KbFileSummary } from './09-qa.js';

export function kbFilesPrompt(files: KbFileSummary[], empty: string, sections = false): string {
  const listed = files.filter((f) => isListableName(f.relPath));
  const omitted = files.length - listed.length;
  const body = listed
    .map(
      (f) =>
        `- ${f.relPath} — ${safeTitle(f.title)}` +
        (sections && f.sectionHeadings.length > 0
          ? `\n    sections: ${f.sectionHeadings.slice(0, 8).map(safeTitle).join('; ')}`
          : ''),
    )
    .join('\n');
  return [
    ...(body ? [fencedAgentBlock(body)] : omitted === 0 ? [empty] : []),
    ...(omitted > 0
      ? [
          `(${omitted} knowledge base files have names that cannot be listed safely and are left out.)`,
        ]
      : []),
  ].join('\n');
}
