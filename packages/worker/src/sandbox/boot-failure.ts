import { ConfigUnavailableError, stripAnsi } from '@haive/shared';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import { TaskCancelledError } from '../step-engine/step-definition.js';
import { redactCredentialText } from '@haive/shared/credential-scan';
import {
  RedactedCauseError,
  boundQueryError,
  safeErrorMessage,
  scrubErrorPaths,
  serializeError,
} from '@haive/shared/logger';
import { scrubWorkerErrorPaths } from '../repo/stored-error.js';

/** Scrub before extracting a line so multiline credentials are withheld as a unit. */
function redactOutput(text: string): string {
  // Colour codes go first: one touching a path or a credential would hide it from both filters.
  const redacted = redactCredentialText(stripAnsi(text));
  // A `file://` URL and a `:` in front of a path hide it from the scrubber.
  return redacted.replace(/file:\/\//gi, '').replace(/:(?=\/(?!\/))/g, ': ');
}

/** Container logs include request routes and module paths the user needs to diagnose the app. */
export function scrubAppOutput(text: string): string {
  return scrubWorkerErrorPaths(redactOutput(text));
}

export function scrubBootOutput(text: string, projectDir?: string): string {
  return scrubErrorPaths(redactOutput(text), undefined, projectDir);
}

// A completed job has no failed-job log, so this line is the only record of the error.
// Keep pino's whole serialization (stack frames, stdout, cause, custom fields) with its
// paths, which logs may hold (error-diagnostics.md). Top-level strings are checked for
// credentials, colour codes first, and an exec's argument list (`cmd`, `spawnargs`) is
// withheld, since it can carry them. Nested objects are logged as the shared logger
// logs them.
export function serializeBootError(err: unknown) {
  const base = serializeError(err);
  if (boundQueryError(err) || !base || typeof base !== 'object') return base;
  const { cmd } = (err ?? {}) as Record<string, unknown>;
  return redactBootFields(base, cmd);
}

function redactBootFields(base: object, cmd: unknown) {
  const redact = (text: string) =>
    redactCredentialText(
      stripAnsi(typeof cmd === 'string' && cmd ? text.replaceAll(cmd, '[command]') : text),
    );
  return Object.fromEntries(
    Object.entries(base).map(([key, value]) => [
      key,
      (key === 'cmd' && typeof value === 'string') || (key === 'spawnargs' && Array.isArray(value))
        ? '[command]'
        : typeof value === 'string'
          ? redact(value)
          : value,
    ]),
  );
}

const SILENT_COMMAND = 'A command failed or timed out without saying why.';

/** The step has room for multiline diagnostics. A panel summary attached by the runner
 *  can already have discarded everything after the first line. */
export function appLaunchFailure(err: unknown, projectDir: string): string {
  if (boundQueryError(err)) return safeErrorMessage(err);
  const { stderr, stdout, cmd } = (err ?? {}) as Record<string, unknown>;
  let message = safeErrorMessage(err);
  if (typeof cmd === 'string' && cmd) {
    // Node's exec error can be just the command echo. Preserve independent
    // diagnostics such as a spawn error without displaying the invocation.
    message = message.replaceAll(cmd, '').replace(/^Command failed:\s*/, '');
  }
  const text = [stderr, message, stdout].find(
    (value): value is string => typeof value === 'string' && !!value.trim(),
  );
  return text ? scrubBootOutput(text, projectDir).trim() : SILENT_COMMAND;
}

/** The text a failed boot is explained with: what the thrower chose, else the stderr of an exec
 *  error, whose message is its whole command line, else the message. */
function bootFailureText(err: unknown): string {
  if (boundQueryError(err)) return safeErrorMessage(err);
  const { bootSummary, stderr, cmd } = (err ?? {}) as Record<string, unknown>;
  if (typeof bootSummary === 'string') return bootSummary;
  if (typeof stderr === 'string' && stderr.trim()) return stderr;
  if (typeof cmd === 'string') return SILENT_COMMAND;
  return safeErrorMessage(err);
}

// A VNC close carries the reason unchanged. Reserve its 123 UTF-8 bytes including
// the ellipsis here, while the cause and the repair hint are still distinguishable.
export const BOOT_FAILURE_REASON_MAX = 123;
// HTTP-only ensures can keep the longer pre-flight diagnosis.
export const ACCESS_FAILURE_REASON_MAX = 200;

function bytePrefix(text: string, bytes: number): string {
  let end = 0;
  for (const char of text) {
    bytes -= Buffer.byteLength(char);
    if (bytes < 0) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/** Errors that say "not now" instead of "the app does not boot": the job fails and the panels
 *  keep asking. */
export function isNotABootFailure(err: unknown): boolean {
  return (
    err instanceof CheckoutUnavailableError ||
    err instanceof ConfigUnavailableError ||
    err instanceof TaskCancelledError ||
    (err as { retryable?: unknown } | null)?.retryable === true ||
    boundQueryError(err) !== undefined
  );
}

export class AppRelaunchError extends RedactedCauseError {
  serializeCause(): unknown {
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

/** Pick from the scrubbed install output or launch tail, which may start
 * with a banner or a partial line. Keep ordinary exception summaries separate. */
export function appOutputFailureReason(output: string, projectDir: string): string | undefined {
  let last: string | undefined;
  for (const raw of scrubBootOutput(output, projectDir).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    last = line;
    // Match exception suffixes directly so a long word cannot be rescanned at every offset.
    if (/(?<![\w/.-])(?:error|fatal|failed)(?![\w/-]|\.\w)|\bERR!|(?:Error|Exception):/i.test(line))
      break;
  }
  return last && limitBootReason(last, ACCESS_FAILURE_REASON_MAX);
}

/** One line for the access panels, with no credential or host path in it. */
export function bootFailureReason(
  err: unknown,
  max = BOOT_FAILURE_REASON_MAX,
  projectDir?: string,
): string {
  const clean = scrubBootOutput(bootFailureText(err), projectDir);
  const line =
    clean
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? 'The app did not start.';
  return limitBootReason(line, max, err);
}

function limitBootReason(line: string, max: number, err?: unknown): string {
  if (Buffer.byteLength(line) <= max) return line;

  // Shorten the scrubbed cause first. Only trim the file name if it crowds
  // out the location and cause. Never splice raw text back into the panel.
  const { bootLocation, bootHint } = (err ?? {}) as Record<string, unknown>;
  const hint =
    typeof bootHint === 'string' && line.endsWith(' ' + bootHint)
      ? line.slice(-(bootHint.length + 1))
      : '';
  const ellipsis = Buffer.byteLength('…');
  const room = max - Buffer.byteLength(hint) - ellipsis;
  if (room < 0) return bytePrefix(hint.trimStart() || line, max);
  if (typeof bootLocation === 'string' && bootLocation) {
    const location = line.indexOf(bootLocation);
    const locationBytes = Buffer.byteLength(bootLocation + ': ');
    if (location > 0 && Buffer.byteLength(line.slice(0, location)) + locationBytes >= room) {
      // Both parts may be oversized. Share what remains after reserving
      // the location, hint and ellipses, giving the file any unused space.
      const tail = line.slice(location);
      const fileRoom = Math.max(
        Math.floor((room - locationBytes - ellipsis) / 2),
        max - Buffer.byteLength(tail) - ellipsis,
      );
      if (fileRoom > 0) {
        const shortened = bytePrefix(line, fileRoom) + '…' + tail;
        if (Buffer.byteLength(shortened) <= max) return shortened;
        return bytePrefix(shortened, room) + '…' + hint;
      }
    }
  }
  return bytePrefix(line, room) + '…' + hint;
}
