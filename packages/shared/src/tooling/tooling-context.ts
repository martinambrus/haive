import { z } from 'zod';

// No image label attests the actual Claude executable (custom binaries/wrappers are supported).
// This is an explicit behavioral contract, not a version probe. Binary upgrades alone do not re-ask.
export const CLAUDE_LOADER_CONTRACT = 'claude-2.1.332-projection-v1';
export const GEMINI_LOADER_CONTRACT = 'gemini-0.73.0-projection-v1';
export const GROK_LOADER_CONTRACT = 'grok-hooks-v1';
export const TOOLING_CONTRACTS = {
  claude: CLAUDE_LOADER_CONTRACT,
  gemini: GEMINI_LOADER_CONTRACT,
  grok: GROK_LOADER_CONTRACT,
} as const satisfies Record<ToolingFamily, string>;

export const decisionFamilySchema = z.enum(['claude', 'gemini', 'grok']);
export type DecisionFamily = z.infer<typeof decisionFamilySchema>;
export type ToolingFamily = DecisionFamily;
export const TOOLING_CWD_DEPTH = 32;
export const logicalCwdSchema = z
  .string()
  .max(4096)
  .refine(
    (p) =>
      p === '.' ||
      (p.length > 0 &&
        !p.includes('\\') &&
        !p.includes('\0') &&
        !p.startsWith('/') &&
        p.split('/').every((s) => s !== '' && s !== '.' && s !== '..') &&
        p.split('/').length <= TOOLING_CWD_DEPTH),
  );

// The timeline and the API must agree on which event locators can be reviewed.
// The API separately checks the repository, task and owner before reading any files.
export const toolingEventContextSchema = z
  .object({
    family: decisionFamilySchema,
    contract: z.string(),
    state: z.string().optional(),
    reason: z.string().optional(),
    cwdRel: logicalCwdSchema,
    source: z.object({
      treeRel: z.union([z.literal(''), logicalCwdSchema.regex(/^\.haive\/worktrees\/[^/]+$/)]),
    }),
  })
  .refine(
    (p) =>
      p.contract === TOOLING_CONTRACTS[p.family] &&
      p.state !== 'unsupported' &&
      p.reason !== 'snapshot',
  );

// Reports escape raw strings before truncation. Reviews escape serialized JSON, including on reveal.
export function escapeToolingDisplayText(text: string) {
  return text.replace(
    /[\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu,
    // JSON needs one escape per UTF-16 code unit, including both halves of a tag or variation selector.
    (c) =>
      c
        .split('')
        .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
        .join(''),
  );
}

export function toolingDisplayJson(value: unknown, indent = 2) {
  // JSON.stringify already escapes C0 in strings. Its formatting newlines must stay intact.
  return escapeToolingDisplayText(JSON.stringify(value, null, indent));
}

/** A content-sized inline code span, so a repository name inside Markdown prose stays literal text. */
export function toolingInlineCode(text: string): string {
  const flat = text.replace(/[\r\n]+/g, ' ');
  let width = 1;
  for (const match of flat.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = '`'.repeat(width);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}
