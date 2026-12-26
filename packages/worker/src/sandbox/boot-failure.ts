import { stripAnsi } from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import {
  boundQueryError,
  safeErrorDetails,
  safeErrorMessage,
  scrubErrorPaths,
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

// A completed job has no failed-job log. Keep the stack and multiline DDEV
// diagnosis here, without serializing an exec's raw arguments or credentials.
export function serializeBootError(err: unknown) {
  const { name, code } = safeErrorDetails(err);
  const { stderr, cmd } = (err ?? {}) as Record<string, unknown>;
  const scrub = (text: string) =>
    scrubBootOutput(typeof cmd === 'string' && cmd ? text.replaceAll(cmd, '[command]') : text);
  return {
    type: name,
    code,
    message: scrub(safeErrorMessage(err)),
    stack: err instanceof Error && err.stack ? scrub(err.stack) : undefined,
    stderr: typeof stderr === 'string' ? scrub(stderr) : undefined,
  };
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

/** The longest boot failure reason the access panels show, the ellipsis included. */
export const BOOT_FAILURE_REASON_MAX = 200;

/** One line for the access panels, with no credential or host path in it. */
export function bootFailureReason(
  err: unknown,
  max = BOOT_FAILURE_REASON_MAX,
  projectDir?: string,
): string {
  const clean = scrubBootOutput(bootFailureText(err), projectDir);
  const line = clean
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return 'The app did not start.';
  if (line.length <= max) return line;
  // Shorten the scrubbed cause first. Only trim the file name if it crowds
  // out the location and cause. Never splice raw text back into the panel.
  const { bootLocation, bootHint } = (err ?? {}) as Record<string, unknown>;
  if (typeof bootHint === 'string' && line.endsWith(bootHint)) {
    const hint = line.slice(-(bootHint.length + 1));
    const room = max - hint.length - 1;
    if (typeof bootLocation === 'string' && bootLocation) {
      const location = line.indexOf(bootLocation);
      const cause = location + bootLocation.length + ': '.length;
      if (location > 0 && cause >= room) {
        // Both parts may be oversized. Share what remains after reserving
        // the location, hint and ellipses, giving the file any unused space.
        const available = room - (cause - location) - 1;
        const fileRoom = Math.max(Math.floor(available / 2), max - (line.length - location) - 1);
        if (fileRoom > 0) {
          const shortened = `${line.slice(0, fileRoom)}…${line.slice(location)}`;
          if (shortened.length <= max) return shortened;
          return `${shortened.slice(0, room)}…${hint}`;
        }
      }
    }
    if (room > 0) return `${line.slice(0, room)}…${hint}`;
  }
  return `${line.slice(0, max - 1)}\u2026`;
}
