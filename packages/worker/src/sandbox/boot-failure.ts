import { constants } from 'node:os';
import { ConfigUnavailableError, stripAnsi } from '@haive/shared';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import { TaskCancelledError } from '../step-engine/step-definition.js';
import { redactCredentialText } from '@haive/shared/credential-scan';
import {
  boundQueryError,
  safeErrorDetails,
  safeErrorMessage,
  redactToolOutput,
  scrubErrorPaths,
  serializeError,
} from '@haive/shared/logger';
import { scrubWorkerErrorPaths } from '../repo/stored-error.js';

/** Container logs include request routes and module paths the user needs to diagnose the app. */
export function scrubAppOutput(text: string): string {
  return scrubWorkerErrorPaths(redactToolOutput(text));
}

export function scrubBootOutput(text: string, projectDir?: string): string {
  return scrubErrorPaths(redactToolOutput(text), undefined, projectDir);
}

export function isBootCommandError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    ('cmd' in err || 'spawnargs' in err || 'stdout' in err || 'stderr' in err)
  );
}

export function bootCommandDetails(err: unknown) {
  if (!isBootCommandError(err) || boundQueryError(err)) return {};
  const { killed, signal, code } = err as Record<string, unknown>;
  if (typeof code === 'number') return { reason: 'nonzero_exit', exitCode: code };
  if (code === 'ETIMEDOUT') return { reason: 'timed_out' };
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { reason: 'output_limit' };
  // Node also kills a child on buffer overflow, but that error carries a string code.
  if (killed === true && signal === 'SIGTERM' && code == null)
    return { reason: 'timed_out', signal };
  if (typeof signal === 'string' && Object.hasOwn(constants.signals, signal))
    return { reason: 'signal', signal };
  return { reason: 'spawn_failed' };
}

// A probe can wrap the Docker error. Preserve its exit status without copying
// either message, even when the exception has no command fields.
export function runnerFailureDetails(err: unknown) {
  const command = !isBootCommandError(err) && err instanceof Error ? err.cause : err;
  return { ...safeErrorDetails(err), ...bootCommandDetails(command) };
}

// A completed job has no failed-job log. Preserve command termination details
// here because the message and stack can both echo the command and its output.
export function serializeBootError(err: unknown) {
  if (boundQueryError(err)) return serializeError(err);
  if (isBootCommandError(err)) {
    const { name, code } = safeErrorDetails(err);
    return { type: name, code, ...bootCommandDetails(err) };
  }
  const base = serializeError(err);
  return base && typeof base === 'object' ? redactBootFields(base) : base;
}

export function redactBootFields(base: object) {
  return Object.fromEntries(
    Object.entries(base).map(([key, value]) => [
      key,
      typeof value === 'string' ? redactCredentialText(stripAnsi(value)) : value,
    ]),
  );
}

export function bootFailureDetails(err: unknown) {
  const { bootDetails } = (err ?? {}) as {
    bootDetails?: { reason?: string; container?: string; exitCode?: number };
  };
  if (bootDetails?.reason === 'app_start_failed' || bootDetails?.reason === 'app_relaunch_failed') {
    const command = !isBootCommandError(err) && err instanceof Error ? err.cause : err;
    return {
      container: bootDetails.container,
      reason: bootDetails.reason,
      ...bootCommandDetails(command),
    };
  }
  if (bootDetails?.reason === 'app_unresponsive')
    return { container: bootDetails.container, reason: bootDetails.reason };
  if (
    bootDetails?.reason !== 'ddev_start_failed' &&
    bootDetails?.reason !== 'ddev_inspection_failed' &&
    bootDetails?.reason !== 'ddev_removal_failed' &&
    bootDetails?.reason !== 'ddev_resume_failed'
  )
    return {};
  const { reason, container, exitCode } = bootDetails;
  return { reason, container, exitCode };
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
