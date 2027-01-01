import { withToolOutput } from '../tool-output-error.js';
import { stripAnsi } from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { safeErrorDetails } from '@haive/shared/logger';
import {
  ACCESS_FAILURE_REASON_MAX,
  bootFailureReason,
  isNotABootFailure,
  isBootCommandError,
  redactBootFields,
} from './boot-failure.js';

// The logger's SERIALIZE_CAUSE, spelled out: a class body evaluates its keys when the module loads,
// and a test that mocks `@haive/shared/logger` would otherwise hand it `undefined`. The relaunch
// tests run `serializeError` on this class, so a mismatch fails them.
const SERIALIZE_CAUSE = Symbol.for('haive.serialize-cause');

export class AppRunnerRemovalError extends Error {
  readonly bootDetails;

  constructor(container: string, cause: unknown) {
    super(`Could not remove app runner ${container}`, { cause });
    this.name = 'AppRunnerRemovalError';
    this.bootDetails = { reason: 'app_start_failed', container } as const;
  }

  [SERIALIZE_CAUSE]() {
    // The wrapper names the operation, but Docker can echo stderr in its own message and stack.
    return safeErrorDetails(this.cause);
  }
}

export class AppRelaunchError extends Error {
  [SERIALIZE_CAUSE](): unknown {
    // An aggregate can contain exec errors alongside ordinary exceptions.
    // Keep their termination details without the command or its output.
    const seen = new Set<unknown>();
    const serialize = (err: unknown): unknown => {
      if (seen.has(err)) return '[circular]';
      if (typeof err === 'string') return redactCredentialText(stripAnsi(err));
      if (!err || typeof err !== 'object') return undefined;
      seen.add(err);
      const { name, message, stack, code, cause, killed, signal, errors } = err as Record<
        string,
        unknown
      >;
      const fields = isBootCommandError(err)
        ? { name, code, signal, killed }
        : { name, message, stack, code, signal, killed };
      const diagnostics = Object.fromEntries(
        Object.entries(fields).filter(
          ([key, value]) =>
            typeof value === 'string' ||
            typeof value === 'number' ||
            (key === 'signal' && value === null) ||
            (key === 'killed' && typeof value === 'boolean'),
        ),
      );
      return {
        ...redactBootFields(diagnostics),
        cause: serialize(cause),
        ...(Array.isArray(errors) ? { errors: errors.map(serialize) } : {}),
      };
    };
    return serialize(this.cause);
  }
}

// A replacement job persists the thrown message itself. Keep typed deferrals intact,
// but never send a command echo or raw stderr to its logs or the waiting panels.
export function rethrowRelaunchFailure(
  err: unknown,
  projectDir: string,
  container?: string,
): never {
  if (isNotABootFailure(err)) throw err;
  const failure = new AppRelaunchError(
    bootFailureReason(err, ACCESS_FAILURE_REASON_MAX, projectDir),
    {
      cause: err,
    },
  );
  if (container)
    Object.assign(failure, { bootDetails: { reason: 'app_relaunch_failed', container } });
  throw isBootCommandError(err) ? withToolOutput(failure) : failure;
}
