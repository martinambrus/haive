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

export function scrubControlOutput(error: unknown, roots?: readonly string[]): string {
  const clean = redactToolOutput(safeErrorMessage(error));
  // Tool prefixes can touch a path. Keep web URLs intact and apply the same root
  // policy to the suffix that ordinary diagnostics treat as a relative path.
  return scrubErrorPaths(clean, roots).replace(
    /[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^\s"'`<>]+|(?<=[a-zA-Z])\/[^\s"'`<>:,;!?()[\]{}]*/g,
    (token) => (token.startsWith('/') ? scrubErrorPaths(token, roots) : token),
  );
}
