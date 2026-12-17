import type { CliCommandSpec } from '../../cli-adapters/types.js';

/** A wrapper's own key stored as a secret, aliased onto the claude binary's token: the adapter's
 *  alias runs before secrets merge. Ollama fills only a missing or placeholder token; `alias` wins. */
export function aliasSecretTokens(
  env: Record<string, string>,
  secrets: Record<string, string>,
  alias?: string,
): void {
  if (env.OLLAMA_API_KEY && (!env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN === 'ollama')) {
    env.ANTHROPIC_AUTH_TOKEN = env.OLLAMA_API_KEY;
    env.ANTHROPIC_API_KEY = env.OLLAMA_API_KEY;
  }
  const token = alias === undefined ? undefined : secrets[alias];
  if (token) {
    env.ANTHROPIC_AUTH_TOKEN = token;
    env.ANTHROPIC_API_KEY = token;
  }
}

/**
 * Build a user-facing error message for a CLI invocation.
 *
 * Surfaces content in priority order: spawn error (timeout, crash) → stderr tail
 * → stdout tail. Stdout fallback catches cases where CLIs like Claude Code or
 * Z.AI emit the API error on stdout (e.g. "API Error: {...code:500}") and exit
 * non-zero with empty stderr.
 */
export function formatCliErrorMessage(
  exitCode: number | null,
  stderr: string,
  stdout: string,
  spawnError: string | undefined,
): string | null {
  if (spawnError) return spawnError;
  if (exitCode === 0) return null;
  const stderrTail = stripBenignCliNoise(stderr);
  if (stderrTail.length > 0) return stderrTail.slice(-2000);
  const stdoutTail = stripBenignCliNoise(stdout);
  if (stdoutTail.length > 0) return stdoutTail.slice(-2000);
  return `cli exited with code ${exitCode ?? 'unknown'}`;
}

// CLIs print benign advisories that are NOT failure causes but were becoming the
// surfaced error (each was the stderr/stdout tail and masked the real message):
//  - claude-code, when its `.claude.json` seed is absent ("Claude configuration
//    file not found … A backup file exists … restore by running: cp …"); it then
//    continues with a fallback.
//  - codex, "Reading additional input from stdin..." — printed while it keeps
//    stdin open for steering; the real error (e.g. "You've hit your usage limit")
//    lands on the other stream / later in the same one.
// Strip these lines so the genuine error — or the stdout fallback — surfaces. The
// full text stays in rawOutput/streamLog. The advisory strings are volatile
// upstream wording: if reworded we simply stop stripping (show it), never crash.
const BENIGN_CLI_NOISE_LINE =
  /^(Claude configuration file not found at:|A backup file exists at:|You can manually restore it by running:|Reading additional input from stdin)/;

// The claude binary also logs STRUCTURED diagnostics to stderr for its own internal
// side queries — conversation titling, and similar background calls:
//
//   [claude-code:unrecognized_model] {"model":"…","query_source":"generate_session_title"}
//
// These are NOT the run's outcome. The binary emits them and carries on: the line
// above appears BEFORE the session `init` event, and the session then starts fine.
// But stderr outranks stdout in formatCliErrorMessage, so one of these would become
// the surfaced error and bury the real failure sitting in the stream-json result —
// observed exactly that on an OpenRouter task, where the step reported
// `unrecognized_model … generate_session_title` while the actual cause was a 400 on
// the main request. The wrong sentence sent the diagnosis in the wrong direction.
//
// Keyed on the STRUCTURE, not the wording: a bracketed `[tag:class]` prefix followed
// by a JSON object carrying `query_source`, which is what marks the line as being
// about an internal sub-query rather than the invocation. If the binary reworks this
// format we simply stop stripping (the line shows again) — never a crash, and the
// full text always remains in rawOutput/streamLog either way.
const CLI_SIDE_QUERY_DIAGNOSTIC_LINE = /^\[[a-z0-9-]+:[a-z0-9_]+\]\s*\{.*"query_source"\s*:/i;

function stripBenignCliNoise(text: string): string {
  return text
    .split('\n')
    .filter(
      (line) =>
        !BENIGN_CLI_NOISE_LINE.test(line.trim()) &&
        !CLI_SIDE_QUERY_DIAGNOSTIC_LINE.test(line.trim()),
    )
    .join('\n')
    .trim();
}

export function quoteArg(arg: string): string {
  // Pretty-print quoting for the terminal viewer. Output stays a valid
  // shell-quoted token (copy-paste works) but prefers whichever quote style
  // keeps the body readable:
  //   - no special chars     -> bare
  //   - has `'` only         -> double-quoted (apostrophe doesn't need escape)
  //   - everything else      -> single-quoted (no inner escaping needed at all)
  // The previous version always used POSIX `'\''` close-reopen escapes which
  // are technically correct but visually noisy when the prompt body has
  // English contractions ("don't", "it's").
  if (arg === '' || /[\s"'`$\\!<>|&;()[\]*?#~]/.test(arg)) {
    if (arg.includes("'") && !/[`$\\]/.test(arg)) {
      // Safe to use double quotes: only `"`, `\`, `$`, backtick require
      // escaping inside `"..."`, and we just confirmed none of `$ \\ \``
      // appear. Escape any literal `"` so the wrapping quotes stay matched.
      return `"${arg.replace(/"/g, '\\"')}"`;
    }
    // Single-quoted form. If the arg ALSO contains `'`, fall back to the
    // POSIX close-escape-reopen idiom — uglier but still copy-pasteable.
    return `'${arg.replace(/'/g, `'\\''`)}'`;
  }
  return arg;
}

export function formatCliHeader(spec: CliCommandSpec, workdir: string): string {
  // Echo the full untruncated invocation. Long prompts (a couple of KB
  // including system-prompt payloads) wrap in xterm but stay in scrollback,
  // which is the observability win — being able to copy-paste the exact
  // command is more valuable than keeping the header to a single line.
  const parts = [spec.command, ...spec.args.map(quoteArg)];
  const cmdLine = parts.join(' ');
  // ANSI: dim grey for metadata, cyan `$` prompt, default for the command.
  // \r\n keeps xterm aligned across line endings.
  let header = `\x1b[2m# workdir: ${workdir}\x1b[0m\r\n` + `\x1b[36m$\x1b[0m ${cmdLine}\r\n`;
  // Steering mode feeds the prompt on stdin (NDJSON), so the command line above
  // omits it — surface it on its own line so the viewer still shows what was
  // asked.
  if (spec.stdinInitial) {
    const promptText = extractStdinPromptText(spec.stdinInitial);
    if (promptText) header += `\x1b[2m# stdin prompt: ${promptText}\x1b[0m\r\n`;
  }
  // codex's app-server takes its prompt in a JSON-RPC request, so the command line omits it too.
  if (spec.codexAppServer) {
    header += `\x1b[2m# turn prompt: ${spec.codexAppServer.prompt}\x1b[0m\r\n`;
  }
  return header;
}

/** Pull the human prompt text out of a steering stdinInitial NDJSON line for the
 *  terminal header. Returns '' if it isn't the expected user-message shape. */
function extractStdinPromptText(stdinInitial: string): string {
  try {
    const obj = JSON.parse(stdinInitial.trim()) as {
      message?: { content?: Array<{ type?: string; text?: string }> };
    };
    const blocks = obj.message?.content ?? [];
    return blocks.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('');
  } catch {
    return '';
  }
}

export function tryJsonParse(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}
