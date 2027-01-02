import { fencedLines } from '@haive/shared/markdown-fences';
import { readFrontmatterFields } from '../../step-engine/steps/_yaml-scalar.js';

/** Lightweight YAML frontmatter splitter — reads fields with
 *  `readFrontmatterFields` (quoted values, block scalars, one nested level as
 *  dotted keys; no anchors, no multi-line plain or quoted strings). Returns the
 *  frontmatter as a flat record plus the body. Bundle agents authored with full
 *  YAML may lose structure here; the decoder is forgiving — unknown frontmatter
 *  keys are passed through unchanged for downstream consumers. */
export function splitFrontmatter(raw: string): {
  frontmatter: Record<string, string>;
  body: string;
} {
  const text = raw.replace(/^﻿/, '');
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
    return { frontmatter: {}, body: text };
  }
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const after = text.slice(`---${newline}`.length);
  const endMarker = `${newline}---${newline}`;
  const endIdx = after.indexOf(endMarker);
  if (endIdx < 0) return { frontmatter: {}, body: text };
  const fmText = after.slice(0, endIdx);
  const body = after.slice(endIdx + endMarker.length);
  return { frontmatter: readFrontmatterFields(fmText), body };
}

/** Parse a YAML inline-array string `[a, b, c]` into trimmed string entries.
 *  Returns an empty array when the input is empty or malformed. */
export function parseInlineArray(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    return trimmed.length === 0 ? [] : [trimmed];
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  return inner
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Extract the first H1 heading (`# Title`) from a markdown body. Returns
 *  null when no H1 is present. */
export function firstH1(body: string): string | null {
  // Skip fenced code. A `#` inside a fence is a SHELL COMMENT, not a heading, and reading
  // one as the document title mislabels the item everywhere it is then shown. MEASURED on an
  // imported Drupal reviewer agent whose body opens a ```bash block with
  // `# These MUST pass before committing`: that became its title, so agent discovery was
  // asked to judge a code reviewer presented as a commit gate — and one model declined it on
  // exactly that description. The file has no real H1, so with the fence respected the title
  // falls back to the id, which is what the caller wants.
  const lines = body.split(/\r?\n/);
  const inside = fencedLines(lines);
  for (const [i, raw] of lines.entries()) {
    if (inside[i]) continue;
    const match = raw.match(/^#\s+(.+?)\s*$/);
    if (match && match[1]) return match[1];
  }
  return null;
}
