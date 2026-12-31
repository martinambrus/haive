import { LOG_DETAILS_ONLY } from '@haive/shared/logger';

// Tool output belongs in the owner's diagnosis. The logger also checks this marker
// through causes, so a wrapper can safely retain the original error.
export class ToolOutputError extends Error {
  readonly code = 'tool_failed';

  constructor(message: string) {
    super(message);
    withToolOutput(this);
  }
}

// Some failures already have a type or exit code that controls recovery.
export function withToolOutput<T extends Error>(error: T): T {
  return Object.defineProperty(error, LOG_DETAILS_ONLY, { value: true });
}

/** Only return structural fields. A spawn error can include the command and its arguments. */
export function toolFailureDetails(result: {
  exitCode?: number | null;
  timedOut?: boolean;
  error?: string;
}) {
  const exitCode = result.exitCode ?? null;
  const reason = result.timedOut
    ? 'timed_out'
    : result.error
      ? 'spawn_failed'
      : exitCode === null
        ? 'no_exit'
        : 'nonzero_exit';
  return { exitCode, reason };
}
