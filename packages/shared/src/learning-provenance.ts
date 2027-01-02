import { createHash } from 'node:crypto';
import { z } from 'zod';
import { PR_NUMBER_PATTERN } from './forge/op-args.js';
import { fullCommitSha } from './forge/types.js';

// A bad reference loses only itself. No free text crosses into a stamp or either shared store.
const incidentId = z.uuid().optional().catch(undefined);
const motivationSchema = z.object({
  findingId: incidentId,
  gateRejectionEventId: incidentId,
  prEventId: incidentId,
  prNumber: z.string().regex(new RegExp(PR_NUMBER_PATTERN)).optional().catch(undefined),
  landedSha: z
    .string()
    .refine((value) => fullCommitSha(value) !== undefined)
    .optional()
    .catch(undefined),
  revertEventId: incidentId,
});
export type LearningMotivation = Partial<Record<keyof z.infer<typeof motivationSchema>, string>>;

export function learningMotivation(value: unknown): LearningMotivation | undefined {
  const result = motivationSchema.safeParse(value);
  if (!result.success) return undefined;
  const fields = Object.entries(result.data).filter(([, v]) => v !== undefined);
  return fields.length ? Object.fromEntries(fields) : undefined;
}

/** Retain the origin and the last five corrections; older update records are dropped. */
export const LEARNING_UPDATE_HISTORY_MAX = 5;

// A bad identity must not discard the rest of the stamp or break the enclosing HTML comment.
const cliSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);
const modelSchema = z
  .string()
  .max(256)
  .refine((value) => value.trim().length > 0 && !/[<>\p{Cc}\p{Zl}\p{Zp}]/u.test(value));

const stampSchema = z.object({
  taskId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  date: z.iso.datetime(),
  /** Stable operation: apply hash + entry hash; accepts the original entry-only hash. */
  operationId: z
    .string()
    .regex(/^[a-f0-9]{64}(?::[a-f0-9]{64})?$/)
    .optional(),
  cli: cliSchema.nullable().catch(null).optional(),
  model: modelSchema.nullable().catch(null).optional(),
  motivation: z.unknown().transform(learningMotivation).optional(),
});
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const provenanceSchema = z.object({
  version: z.literal(1),
  origin: z.union([z.literal('unknown'), stampSchema.extend({ bodyHash: hashSchema })]),
  updates: z
    .array(stampSchema.extend({ beforeHash: hashSchema, afterHash: hashSchema }))
    .max(LEARNING_UPDATE_HISTORY_MAX),
});

export type LearningStamp = z.infer<typeof stampSchema>;
export type LearningProvenance = z.infer<typeof provenanceSchema>;

// This namespace is reserved, even in a quoted sample or a malformed/unclosed block.
// A proposed body is content only: it cannot supply a second authoritative record.
const BLOCK = /<!--\s*haive-learning-provenance\b([\s\S]*?)(?:-->|$)/gi;
const WITH_SEPARATOR = /(?:\r?\n){0,2}<!--\s*haive-learning-provenance\b[\s\S]*?(?:-->|$)/gi;

/** Removing a block can assemble another, so a body nested thousands deep takes a pass for each
 *  level, quadratic in all. Real records nest none. */
const MAX_STRIP_PASSES = 8;

/** Byte-identical on legacy files; a canonical footer strips back to the original final newline. */
export function learningContent(text: string): string {
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass += 1) {
    const previous = text;
    // Removing an inner block can assemble another reserved marker. Every match shrinks text.
    text = text.replace(WITH_SEPARATOR, '');
    if (text === previous) return text;
  }
  // Nested past the limit: nothing from the first marker on is kept.
  const marker = text.search(WITH_SEPARATOR);
  return marker < 0 ? text : text.slice(0, marker);
}

export function parseLearningRecord(text: string): {
  content: string;
  provenance: LearningProvenance;
} {
  const unknown: LearningProvenance = { version: 1, origin: 'unknown', updates: [] };
  const blocks = [...text.matchAll(BLOCK)];
  const block = blocks.length === 1 ? blocks[0] : undefined;
  let provenance = unknown;
  // Only one complete, trailing record is authoritative. Legacy/malformed records never guess.
  if (
    block &&
    block[0].endsWith('-->') &&
    text.slice(block.index + block[0].length).trim() === ''
  ) {
    try {
      const result = provenanceSchema.safeParse(JSON.parse(block[1]!));
      if (result.success) provenance = result.data;
    } catch {
      // A marker with no supported record is still excluded from learning content.
    }
  }
  return { content: learningContent(text), provenance };
}

/** `text` without its trailing newlines. An index loop, since `/\n+$/` backtracks quadratically on a
 *  long newline run that text follows (80,000 of them take 2 s). */
export function trimTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

function canonicalContent(text: string): string {
  return `${trimTrailingNewlines(learningContent(text).replace(/\r\n/g, '\n'))}\n`;
}

export function renderLearningRecord(content: string, provenance: LearningProvenance): string {
  const checked = provenanceSchema.parse(provenance);
  return `${canonicalContent(content)}\n<!-- haive-learning-provenance\n${JSON.stringify(checked)}\n-->\n`;
}

function bodyHash(text: string): string {
  return createHash('sha256').update(canonicalContent(text), 'utf8').digest('hex');
}

/** The deterministic writer supplies the stamp and trusted prior file, never the proposed body. */
export function stampLearningRecord(
  proposedContent: string,
  priorFile: string | null,
  stamp: LearningStamp,
  historyMax = LEARNING_UPDATE_HISTORY_MAX,
): string {
  if (!Number.isInteger(historyMax) || historyMax < 1 || historyMax > LEARNING_UPDATE_HISTORY_MAX) {
    throw new Error('Invalid learning provenance history limit');
  }
  // Only new stamps get explicit nulls. Parsing an older record must keep absent keys absent.
  const checkedStamp = stampSchema.parse({
    ...stamp,
    cli: stamp.cli ?? null,
    model: stamp.model ?? null,
  });
  const afterHash = bodyHash(proposedContent);
  const provenance: LearningProvenance =
    priorFile === null
      ? { version: 1, origin: { ...checkedStamp, bodyHash: afterHash }, updates: [] }
      : parseLearningRecord(priorFile).provenance;
  if (priorFile !== null) {
    const beforeHash = bodyHash(priorFile);
    if (beforeHash === afterHash) return priorFile;
    provenance.updates = [
      ...provenance.updates,
      {
        ...checkedStamp,
        beforeHash,
        afterHash,
      },
    ].slice(-historyMax);
  }
  return renderLearningRecord(proposedContent, provenance);
}
