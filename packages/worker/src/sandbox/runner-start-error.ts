import { withToolOutput } from '../tool-output-error.js';

/** The runtime could not provide a runner, its Docker daemon or a required port. */
export class DdevRunnerStartError extends Error {}

export function runnerStartFailure(message: string, cause?: unknown): DdevRunnerStartError {
  // A caller can log the retained cause separately from the step's diagnosis.
  if (cause instanceof Error && Object.isExtensible(cause)) withToolOutput(cause);
  return withToolOutput(new DdevRunnerStartError(message, { cause }));
}
