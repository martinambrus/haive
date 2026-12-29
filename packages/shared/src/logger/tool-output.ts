import { stripAnsi } from '../cli-providers/auth-banner-parser.js';
import { redactCredentialText } from '../credential-scan.js';
import { safeErrorMessage, scrubErrorPaths } from './errors.js';

/** Scrub before extracting a line so multiline credentials are withheld as a unit. */
export function redactToolOutput(text: string): string {
  // Colour codes go first: one touching a path or a credential would hide it from both filters.
  const redacted = redactCredentialText(stripAnsi(text));
  // A `file://` URL and a `:` in front of a path hide it from the scrubber.
  return redacted.replace(/file:\/\//gi, '').replace(/:(?=\/(?!\/))/g, ': ');
}

/**
 * `roots` limits which standalone absolute paths are hidden (all of them when omitted).
 * `suffixRoots` limits the pass over a `/` touching a letter, which is usually a relative
 * path repair needs (`.ddev/config.yaml`, `I/O`): only a suffix under one of them is hidden,
 * and with none the pass leaves every suffix alone.
 */
export function scrubControlOutput(
  error: unknown,
  roots?: readonly string[],
  suffixRoots: readonly string[] | undefined = roots,
): string {
  const clean = redactToolOutput(safeErrorMessage(error));
  const scrubbed = scrubErrorPaths(clean, roots);
  if (!suffixRoots) return scrubbed;
  // Tool prefixes can touch a path. Keep web URLs intact.
  return scrubbed.replace(
    /[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^\s"'`<>]+|(?<=[a-zA-Z])\/[^\s"'`<>:,;!?()[\]{}]*/g,
    (token) => (token.startsWith('/') ? scrubErrorPaths(token, suffixRoots) : token),
  );
}
