import { stripAnsi } from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import {
  ACCESS_FAILURE_REASON_MAX,
  bootFailureReason,
  isNotABootFailure,
  redactBootFields,
} from './boot-failure.js';

// The logger's SERIALIZE_CAUSE, spelled out: a class body evaluates its keys when the module loads,
// and a test that mocks `@haive/shared/logger` would otherwise hand it `undefined`. The relaunch
// tests run `serializeError` on this class, so a mismatch fails them.
const SERIALIZE_CAUSE = Symbol.for('haive.serialize-cause');

export class AppRelaunchError extends Error {
  [SERIALIZE_CAUSE](): unknown {
    // Sanitize each exec with its own command before any cause can be folded
    // into the parent stack. Keep only diagnostic fields, never argv or env.
    const seen = new Set<unknown>();
    const serialize = (err: unknown): unknown => {
      if (seen.has(err)) return '[circular]';
      if (typeof err === 'string') return redactCredentialText(stripAnsi(err));
      if (!err || typeof err !== 'object') return undefined;
      seen.add(err);
      const { name, message, stack, code, stderr, stdout, cmd, cause, killed, signal, errors } =
        err as Record<string, unknown>;
      const fields = { name, message, stack, code, stderr, stdout, signal, killed };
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
        ...redactBootFields(diagnostics, cmd),
        cause: serialize(cause),
        ...(Array.isArray(errors) ? { errors: errors.map(serialize) } : {}),
      };
    };
    return serialize(this.cause);
  }
}

// A replacement job persists the thrown message itself. Keep typed deferrals intact,
// but never send a command echo or raw stderr to its logs or the waiting panels.
export function rethrowRelaunchFailure(err: unknown, projectDir: string): never {
  if (isNotABootFailure(err)) throw err;
  throw new AppRelaunchError(bootFailureReason(err, ACCESS_FAILURE_REASON_MAX, projectDir), {
    cause: err,
  });
}
