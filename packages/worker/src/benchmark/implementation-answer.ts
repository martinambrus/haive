import { pathSchema } from '@haive/module-benchmarks/contracts';
import { parseJsonLoose } from '../step-engine/steps/_fenced-json.js';
import { parseImplementOutput } from '../step-engine/steps/workflow/07-phase-2-implement.js';

/**
 * The candidate object an implementation answer holds: the step reads the first block (parseJsonLoose)
 * and accepts it through parseImplementOutput; the value returned is the object the model wrote (the
 * native parser drops fields such as `confidence`), or null.
 */
export function parseImplementationAnswer(answer: string): unknown {
  const candidate = parseJsonLoose(answer);
  return parseImplementOutput(candidate) ? candidate : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const safePath = (value: unknown): value is string =>
  typeof value === 'string' && pathSchema.safeParse(value).success;

/**
 * The files an implementation answer reports, read the way the implementation grader reads its output:
 * the keys of a non-empty `mutations` record, else a non-empty `filesTouched` list under a non-blank
 * `summary`. Anything else, an unparsable answer included, reports none.
 */
export function reportedFilesOf(answer: string): string[] {
  const candidate = parseImplementationAnswer(answer);
  if (!isRecord(candidate)) return [];
  const { mutations, filesTouched, summary } = candidate;
  if (isRecord(mutations)) {
    const keys = Object.keys(mutations);
    if (
      keys.length > 0 &&
      keys.every(safePath) &&
      Object.values(mutations).every((v) => typeof v === 'string')
    )
      return keys;
  }
  if (
    typeof summary === 'string' &&
    summary.trim() !== '' &&
    Array.isArray(filesTouched) &&
    filesTouched.length > 0 &&
    filesTouched.every(safePath)
  )
    return filesTouched as string[];
  return [];
}
