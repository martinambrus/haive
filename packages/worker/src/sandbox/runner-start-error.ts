import { withToolOutput } from '../tool-output-error.js';

/** The runtime could not provide a runner, its Docker daemon or a required port. */
export class DdevRunnerStartError extends Error {}

export function runnerStartFailure(message: string, cause?: unknown): DdevRunnerStartError {
  // A caller can log the retained cause separately from the step's diagnosis.
  if (cause instanceof Error && Object.isExtensible(cause)) withToolOutput(cause);
  const error = new DdevRunnerStartError(message, { cause });
  // Haive's own refusal carries no tool output, so logs keep its reason.
  return cause === undefined ? error : withToolOutput(error);
}
