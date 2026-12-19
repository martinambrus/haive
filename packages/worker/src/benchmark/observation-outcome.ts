import type { SettledOutcome } from './settlement.js';

export class OutcomeInvalidError extends Error {
  constructor() {
    super('outcome_invalid');
    this.name = 'OutcomeInvalidError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The inverse of the executor's `outcomeDocument`: the frame bytes are re-sliced from the raw file. */
export function parseOutcomeDocument(doc: string, raw: Buffer): SettledOutcome {
  let value: unknown;
  try {
    value = JSON.parse(doc);
  } catch {
    throw new OutcomeInvalidError();
  }
  if (!isObject(value) || !isObject(value.evidence) || !isObject(value.evidence.raw)) {
    throw new OutcomeInvalidError();
  }
  const { evidence } = value;
  const listed = (evidence.raw as Record<string, unknown>).frames;
  if (!Array.isArray(listed)) throw new OutcomeInvalidError();
  let at = 0;
  const frames = listed.map((f: unknown) => {
    if (!isObject(f) || (f.stream !== 'stdout' && f.stream !== 'stderr')) {
      throw new OutcomeInvalidError();
    }
    const { length } = f;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
      throw new OutcomeInvalidError();
    }
    const bytes = Buffer.from(raw.subarray(at, at + length));
    at += length;
    return { stream: f.stream, bytes };
  });
  if (at !== raw.length) throw new OutcomeInvalidError();
  return {
    ...value,
    evidence: { ...evidence, raw: { ...(evidence.raw as object), frames } },
  } as unknown as SettledOutcome;
}
