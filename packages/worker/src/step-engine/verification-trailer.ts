import type { schema } from '@haive/database';

// The `Haive-Verification` commit trailer and the stored stamp it is written from. A leaf module:
// the squash message builder reads it, and must not pull the gate steps in with it.

export type VerificationStamp = NonNullable<
  (typeof schema.tasks.$inferSelect)['verificationStamp']
>;
export type VerificationCheck = keyof VerificationStamp['checks'];
export type VerificationResult = VerificationStamp['checks'][VerificationCheck];

/** In trailer order. */
export const VERIFICATION_CHECKS = [
  'tests',
  'lint',
  'typecheck',
  'test_management',
  'validation',
  'browser',
  'review',
  'qa',
  'smoke',
] as const satisfies readonly VerificationCheck[];
const RESULTS: readonly VerificationResult[] = [
  'passed',
  'failed',
  'not_run',
  'accepted_risk',
  'stale',
  'none',
];

/** The stored jsonb is never trusted: null unless every field has the expected shape. */
export function parseVerificationStamp(value: unknown): VerificationStamp | null {
  const s = value as Partial<VerificationStamp> | null | undefined;
  if (!s || s.version !== 1 || !Number.isInteger(s.round)) return null;
  if (s.build !== null && typeof s.build !== 'string') return null;
  const checks = s.checks;
  if (!checks || typeof checks !== 'object') return null;
  if (!VERIFICATION_CHECKS.every((name) => RESULTS.includes(checks[name]))) return null;
  return s as VerificationStamp;
}

export function formatVerificationTrailer(stamp: VerificationStamp): string {
  const parts = VERIFICATION_CHECKS.filter((name) => stamp.checks[name] !== 'none').map(
    (name) => `${name.replaceAll('_', '-')}=${stamp.checks[name].replaceAll('_', '-')}`,
  );
  return `Haive-Verification: ${parts.join(' ') || 'none'}`;
}

const OWN_LINE = /^haive-verification[ \t]*:/i;
const GIT_GENERATED = ['Signed-off-by: ', '(cherry picked from commit '];
// A line that starts with a URL is text here: git 2.56 reads it so, older versions as a trailer, and
// only a trailer in a paragraph of its own is read by both.
const TRAILER_LINE = /^[A-Za-z0-9-]+(?:[ \t]+:|:(?!\/\/))/;
const isBlank = (line: string) => line.trim() === '';
const isComment = (line: string) => line.startsWith('#');

/** Whether the last paragraph is a trailer block, as git's `find_trailer_block_start` decides it. */
function endsWithTrailerBlock(lines: string[]): boolean {
  const titleEnd = lines.findIndex((line) => !isComment(line) && isBlank(line));
  if (titleEnd < 0) return false;
  let trailers = 0;
  let others = 0;
  let continuations = 0;
  let generated = false;
  for (let i = lines.length - 1; i >= titleEnd; i--) {
    const line = lines[i]!.trimEnd();
    if (isComment(line)) {
      others += continuations;
      continuations = 0;
    } else if (line === '') {
      others += continuations;
      return (generated && trailers * 3 >= others) || (trailers > 0 && others === 0);
    } else if (GIT_GENERATED.some((prefix) => line.startsWith(prefix))) {
      trailers++;
      continuations = 0;
      generated = true;
    } else if (TRAILER_LINE.test(line)) {
      trailers++;
      continuations = 0;
    } else if (/^\s/.test(line)) {
      continuations++;
    } else {
      others += 1 + continuations;
      continuations = 0;
    }
  }
  return false;
}

/** The message with the stamp's trailer as its only `Haive-Verification` line below the subject.
 *  Without a stamp it only removes such lines. */
export function appendVerificationTrailer(
  message: string,
  stamp: VerificationStamp | null,
): string {
  const lines: string[] = [];
  let removed = false;
  let folding = false;
  for (const [i, line] of message.split('\n').entries()) {
    if (i > 0 && OWN_LINE.test(line)) {
      removed = true;
      folding = true;
      continue;
    }
    // Git reads indented lines as part of the trailer above them, so they go with their line.
    folding &&= /^\s/.test(line) && !isBlank(line);
    if (folding) continue;
    // Removing a line must not leave two blank lines where git would keep one.
    if (removed && isBlank(line) && isBlank(lines.at(-1)!)) continue;
    removed = false;
    lines.push(line);
  }
  // Git looks for the block above trailing blank and comment lines, so the trailer goes there too.
  let end = lines.length;
  while (end > 1 && (isBlank(lines[end - 1]!) || isComment(lines[end - 1]!))) end--;
  const head = lines.slice(0, end);
  const tail = lines.slice(end);
  if (stamp) {
    if (!endsWithTrailerBlock(head)) head.push('');
    head.push(formatVerificationTrailer(stamp));
  }
  return [...head, ...tail].join('\n').trimEnd();
}
