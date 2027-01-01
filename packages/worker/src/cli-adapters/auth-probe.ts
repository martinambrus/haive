import { STATUS_CODES } from 'node:http';
import type { CliAuthStatus } from '@haive/shared';
import { apiKeyHint } from './api-key-hint.js';
import type { CliAuthMode, CliCommandSpec, CliProviderName, CliProviderRecord } from './types.js';
import { providerPlainEnv } from '../secrets/provider-secrets.js';

export class CliAuthProbeUnsupportedError extends Error {
  readonly code = 'cli_auth_probe_unsupported';
  constructor(providerName: CliProviderName) {
    super(`auth probe not implemented for provider ${providerName}`);
    this.name = 'CliAuthProbeUnsupportedError';
  }
}

export interface AuthProbeClassification {
  status: CliAuthStatus;
  message: string;
}

export interface AuthProbeExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
}

import { AUTH_RE } from '../queues/cli-exec/failure-class.js';
import type { BaseCliAdapter } from './base-adapter.js';
import { codexGatewayUrl } from '@haive/shared/usage-window';

const AUTH_PROBE_PROMPT = 'respond with the single word pong';
// `not authenticated` is here for grok: `grok models` exits 0 whether or not it
// has credentials, printing "You are not authenticated." on stdout when it does
// not. Without it in this guard the exit-0 short-circuit below returns `ok` and a
// completely unauthenticated provider reports as signed in. The PATTERNS list
// already carried `not[_\s-]?authenticated` (it classifies as auth_expired) — it
// was simply unreachable for an exit-0 CLI. Same shape as the agy precedent.
// Bare adjectives and a bare 401 are SAFE here and nowhere else: this haystack is the output of
// a fixed two-word probe ("respond with the single word pong"), never an agent's answer, so the
// false-positive risk that forced AUTH_RE to demand HTTP context does not exist.
const AUTH_FAILURE_GUARD =
  /invalid[_\s-]?token|unauthor(ised|ized)|\b401\b|authentication[_\s-]?required|not[_\s-]?authenticated|not[_\s-]?logged[_\s-]?in|please[_\s-]?sign[_\s-]?in/i;

/** Does the probe output show an auth failure?
 *
 *  UNION of this file's bare-word guard and the invocation path's AUTH_RE. It used to be only
 *  the former, which was a strict SUBSET — it lacked `not signed in`, `please log in`,
 *  `authentication_error` and `permission_error` — so a provider whose logged-out message used
 *  any of those probed OK while every real invocation failed. "Test connection" said fine and
 *  the task then died on the first step.
 *
 *  A union, not a replacement: each pattern catches wording the other misses, and over-detecting
 *  here costs a false "not signed in" on a Test button, while under-detecting costs a whole task. */
function probeShowsAuthFailure(haystack: string): boolean {
  return AUTH_FAILURE_GUARD.test(haystack) || AUTH_RE.test(haystack);
}

// Gemini's folder-trust feature, when enabled, overrides --yolo to "default"
// and prints a warning whenever the CWD is not in trustedFolders.json. The
// override forces the probe prompt to require interactive approval and exit
// non-zero. Credentials themselves are valid in this state — auth completed,
// the failure is purely environmental. We treat this as `ok` so the user
// isn't told their saved credentials are broken when they're not.
//
// Note: "YOLO mode is enabled" is NOT in this pattern. Gemini prints that
// banner unconditionally with --yolo, including on auth-fail exits — leaving
// it here would mask "Please set an Auth method" failures as ok.
const TRUST_OVERRIDE_PATTERN =
  /approval[_\s-]?mode[_\s-]?overridden|folder[_\s-]?is[_\s-]?not[_\s-]?trusted/i;

// Gemini's no-creds error message. Distinct enough that we surface it as
// auth_expired so the UI can suggest checking the API key.
const AUTH_METHOD_MISSING_PATTERN =
  /please[_\s-]?set[_\s-]?an[_\s-]?auth[_\s-]?method|specify[_\s-]?one[_\s-]?of[_\s-]?the[_\s-]?following[_\s-]?environment[_\s-]?variables/i;

const PATTERNS: Array<{ pattern: RegExp; status: CliAuthStatus }> = [
  {
    pattern: /\b429\b|rate[_\s-]?limit|too[_\s-]?many[_\s-]?requests|quota[_\s-]?exceeded/i,
    status: 'rate_limited',
  },
  {
    pattern:
      /authorization[_\s-]?denied|access[_\s-]?denied|permission[_\s-]?denied|forbidden|\b403\b|manual\s+authorization\s+is\s+required|fatalauthenticationerror/i,
    status: 'auth_denied',
  },
  {
    pattern: /invalid[_\s-]?client|invalid[_\s-]?grant|client[_\s-]?error/i,
    status: 'auth_denied',
  },
  {
    pattern:
      /invalid[_\s-]?token|(?:invalid|missing)[_\s-]?(?:or[_\s-]+missing[_\s-]+)?api[_\s-]?key|token[_\s-]?expired|sub[_\s-]?expired|credentials[_\s-]?expired|re[-_\s]?auth|not[_\s-]?authenticated|not[_\s-]?logged[_\s-]?in|\bunauthor(ised|ized)\b|\b401\b|please[_\s-]?log[_\s-]?in|please[_\s-]?sign[_\s-]?in|please[_\s-]?run[^\n]*\/?login|\/login\b|\blog\s*in\s+(?:required|needed)|run\s+['"]?amp\s+login/i,
    status: 'auth_expired',
  },
  // Gemini's "Please set an Auth method..." stderr — fired when ~/.gemini has
  // no oauth_creds.json and no GEMINI_API_KEY env. Treat as auth_expired so
  // the UI offers key advice instead of "unknown_error".
  {
    pattern: AUTH_METHOD_MISSING_PATTERN,
    status: 'auth_expired',
  },
  // Antigravity (agy) prints "Authentication required. Please visit the URL to
  // log in" when its OAuth token is missing or expired — and exits 0, so it is
  // also in AUTH_FAILURE_GUARD above to stop an exit-0 probe being misread as ok.
  {
    // `not logged in` is codex's logged-out line (`codex login status`, exit 1). Without it the
    // classifier falls through to unknown_error and the UI shows "auth probe failed" instead of
    // offering a sign-in.
    pattern: /authentication[_\s-]?required|not[_\s-]?logged[_\s-]?in/i,
    status: 'auth_expired',
  },
  {
    pattern:
      /\bENOTFOUND\b|\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|getaddrinfo|network[_\s-]?error/i,
    status: 'network_error',
  },
];

const FRIENDLY_MESSAGES: Record<CliAuthStatus, string> = {
  ok: 'authenticated',
  auth_expired: 'credentials expired — please sign in again',
  auth_denied: 'authentication required — please sign in',
  rate_limited: 'rate limited by provider',
  network_error: 'network error reaching provider',
  timeout: 'auth probe timed out',
  unknown_error: 'auth probe failed',
  unknown: 'auth status unknown',
};

export const AUTH_PROBE_MESSAGE_LIMIT = 300;

// A bare number can be a stack frame or port. Require a status prefix or a reason phrase.
function hasHttpFailure(text: string): boolean {
  if (/\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)[: ]+[45]\d\d\b/i.test(text)) return true;
  for (const match of text.matchAll(/\b([45]\d\d) /g)) {
    const phrase = STATUS_CODES[Number(match[1])];
    const start = match.index + match[0].length;
    if (phrase && text.slice(start, start + phrase.length).toLowerCase() === phrase.toLowerCase()) {
      return true;
    }
  }
  return false;
}

// Tracing levels are uppercase. A plain "Error:" starts a diagnostic.
const CODEX_LOG_LEVEL =
  /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+)?(TRACE|DEBUG|INFO|WARN|ERROR)\b/;

// Codex writes startup warnings to stderr and its refusal as a JSONL event on stdout.
// Read only the diagnostic field, never an item payload or the whole event.
function codexProbeMessage(result: AuthProbeExecResult): string {
  let fallback = '';
  let structuredError = '';
  let error = '';
  for (const stream of [result.stderr, result.stdout]) {
    const lines: string[] = [];
    let plainFailure: number | undefined;
    let logFailure: number | undefined;
    let status = -1;
    for (const line of stream.split(/\r?\n/)) {
      let text = line.trim();
      const structured = text.startsWith('{');
      let isErrorEvent = false;
      if (structured) {
        try {
          const event = JSON.parse(text) as {
            type?: string;
            error?: { message?: unknown };
            message?: unknown;
          };
          const message = event.error?.message ?? event.message;
          if (typeof message !== 'string' || !message.trim()) continue;
          text = message.trim();
          isErrorEvent = !!event.error || event.type === 'error' || event.type === 'turn.failed';
        } catch {
          continue;
        }
      }
      if (
        /^Reading additional input from stdin/i.test(text) ||
        (/deprecated/i.test(text) && /-c\b|--config|model_reasoning_effort/i.test(text))
      )
        continue;
      if (hasHttpFailure(text)) status = lines.length;
      else if (isErrorEvent) structuredError = text;
      else if (/error\b|\b(failed|refused|rejected)\b/i.test(text)) {
        const level = CODEX_LOG_LEVEL.exec(text)?.[1];
        if (!level) plainFailure ??= lines.length;
        else if (level === 'ERROR') logFailure ??= lines.length;
      }
      lines.push(structured ? text : line);
    }
    if (status >= 0) return lines.slice(status).join('\n').trim();
    const failure = plainFailure ?? logFailure;
    if (failure !== undefined) error ||= lines.slice(failure).join('\n').trim();
    fallback ||= lines.join('\n').trim();
  }
  return structuredError || error || fallback || `exit ${result.exitCode}`;
}

function redactProbeMessage(message: string, secrets: readonly string[]): string {
  // The Test result also becomes persisted provider health. Scrub before clipping.
  for (const secret of secrets) {
    if (secret) message = message.replaceAll(secret, '[redacted]');
  }
  return (
    message
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      // A quote in userinfo must not split the authority and expose the rest of a password.
      .replace(/https?:\/\/(?:[^\s/?#<>]*@)?[^\s"<>]+/gi, (link) => {
        const url = URL.parse(link);
        if (!url || url.username || url.password || url.hash.includes('=')) return '[url]';
        for (const value of url.searchParams.values()) {
          // A bare query token parses as a name with an empty value.
          if (value !== '[redacted]') return '[url]';
        }
        return link;
      })
  );
}

export function classifyAuthProbeOutput(
  result: AuthProbeExecResult,
  {
    providerName,
    authMode,
    envVars,
    cliArgs,
    messageLimit = AUTH_PROBE_MESSAGE_LIMIT,
    secrets = [],
  }: {
    providerName?: CliProviderName;
    authMode?: CliAuthMode;
    envVars?: CliProviderRecord['envVars'];
    cliArgs?: CliProviderRecord['cliArgs'];
    messageLimit?: number;
    secrets?: readonly string[];
  } = {},
): AuthProbeClassification {
  if (result.timedOut) {
    return { status: 'timeout', message: FRIENDLY_MESSAGES.timeout };
  }

  const haystack = `${result.stdout}\n${result.stderr}`;

  if (result.exitCode === 0 && !probeShowsAuthFailure(haystack)) {
    return { status: 'ok', message: FRIENDLY_MESSAGES.ok };
  }

  for (const { pattern, status } of PATTERNS) {
    if (pattern.test(haystack)) {
      if (status === 'auth_expired' || status === 'auth_denied') {
        return {
          status,
          message:
            apiKeyHint(providerName, authMode, envVars, cliArgs) ?? FRIENDLY_MESSAGES[status],
        };
      }
      return { status, message: FRIENDLY_MESSAGES[status] };
    }
  }

  if (TRUST_OVERRIDE_PATTERN.test(haystack) && !AUTH_FAILURE_GUARD.test(haystack)) {
    return { status: 'ok', message: FRIENDLY_MESSAGES.ok };
  }

  const message =
    providerName === 'codex'
      ? codexProbeMessage(result)
      : result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
  return {
    status: 'unknown_error',
    message: redactProbeMessage(message, secrets).slice(0, messageLimit),
  };
}

// `amp usage` prints one line per workspace: "<name>: $<balance> remaining - <url>".
// Execute mode (`amp -x`) — the only mode haive ever uses — consumes paid credits
// and fails outright once the spendable balance hits $0, even though the account
// is fully authenticated and the ad-supported Amp Free tier still works
// interactively. The probe can foresee this, so we surface a non-blocking warning
// while leaving auth_status = ok (the credentials really are valid).
//
// We sum every "$<n> remaining" figure in the output; a positive total anywhere
// means the account can still execute, so we stay quiet. Only a non-positive total
// (or, defensively, an unparseable output → no match → no warning) is flagged,
// so a working paid account is never falsely warned.
export function detectAmpCreditsWarning(usageOutput: string): string | null {
  const matches = [...usageOutput.matchAll(/\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s+remaining/gi)];
  if (matches.length === 0) return null;
  const total = matches.reduce((sum, m) => sum + Number((m[1] ?? '0').replace(/,/g, '')), 0);
  if (total > 0) return null;
  return (
    'amp reports $0 spendable balance. Haive runs every step non-interactively (amp -x), ' +
    'which consumes paid credits only — the ad-supported Amp Free tier cannot execute in ' +
    'non-interactive contexts. Tasks using this provider will fail until you add credits at ' +
    'https://ampcode.com/pay.'
  );
}

export function isAuthProbeSupported(name: CliProviderName): boolean {
  return (
    name === 'claude-code' ||
    name === 'codex' ||
    name === 'gemini' ||
    name === 'amp' ||
    name === 'antigravity' ||
    name === 'grok'
  );
}

/** `codex login status` reads no env key, so a codex key row with a gateway is asked with one
 *  small request through the run's own argv. Null for every other row. */
export function buildGatewayProbeCommand(
  adapter: BaseCliAdapter,
  provider: CliProviderRecord,
  versionDetail?: string,
): CliCommandSpec | null {
  if (provider.name !== 'codex') return null;
  if (codexGatewayUrl(provider.authMode, providerPlainEnv(provider), provider.cliArgs) === null)
    return null;
  // The Test just ran --version, even for an unpinned or cached image.
  const installed = versionDetail?.match(/^codex-cli (\d+\.\d+\.\d+)$/m)?.[1];
  return adapter.buildCliInvocation(
    installed ? { ...provider, cliVersion: installed } : provider,
    AUTH_PROBE_PROMPT,
    { effortLevel: 'low' },
  );
}

export function buildAuthProbeCommand(
  provider: CliProviderRecord,
  executable: string,
): CliCommandSpec {
  const env = providerPlainEnv(provider);
  switch (provider.name) {
    case 'claude-code':
      return {
        command: executable,
        args: [
          '-p',
          AUTH_PROBE_PROMPT,
          '--output-format',
          'text',
          '--dangerously-skip-permissions',
        ],
        env,
      };
    case 'codex':
      // `codex login status` reads the stored credential and prints one of two lines — the
      // same shape as `agy models` / `amp usage` / `grok models`, and for the same reason.
      //
      // It replaces `codex exec --skip-git-repo-check <prompt>`, which ran a full agentic LLM
      // round-trip and blew the 25s probe budget: MEASURED 2026-08-24, a provider whose
      // credentials had just been written reported `timeout`/"auth probe timed out", so a
      // successful sign-in was shown to the user as needing a login. Exactly the antigravity
      // failure recorded above.
      //
      // MEASURED against codex-cli 0.147.0, both states, as the sandbox user:
      //   logged in  -> stdout "Logged in using ChatGPT", exit 0, 0.69s
      //   logged out -> stderr "Not logged in",            exit 1, 0.79s
      // The exit code is the contract; the wording is backed by the `not logged in` pattern
      // below so an exit-0 reword cannot read as ok.
      //
      // KNOWN LIMIT, same as grok's: this detects MISSING credentials, not REVOKED ones — a
      // stale token still prints "Logged in using ChatGPT". `codex doctor --json` does reach
      // the backend and carries a schemaVersion, but it reports a healthy ChatGPT endpoint as
      // "reachable (HTTP 403)", which this file's own 403 pattern classifies auth_denied.
      return {
        command: executable,
        args: ['login', 'status'],
        env,
      };
    case 'gemini':
      return {
        command: executable,
        args: ['-p', AUTH_PROBE_PROMPT, '--output-format', 'text', '--yolo'],
        // GEMINI_CLI_TRUST_WORKSPACE bypasses the folder-trust prompt for the
        // session so --yolo isn't overridden when the sandbox workdir isn't
        // in the user's trustedFolders.json. Without this, gemini downgrades
        // approval mode to "default" and the probe prompt fails non-interactively.
        env: { ...env, GEMINI_CLI_TRUST_WORKSPACE: 'true' },
      };
    case 'amp':
      // `amp usage` hits the Amp API to read the credit balance — fast
      // (~1s) and auth-discriminating. `amp -x "pong"` in contrast sends a
      // full LLM round-trip which routinely exceeds the 25s probe budget.
      return {
        command: executable,
        args: ['usage'],
        env,
      };
    case 'antigravity':
      // `agy models` lists the account's available models via one backend call —
      // fast (~3s) and auth-discriminating, like `amp usage`. The previous
      // `agy -p pong` ran a full agentic LLM round-trip that routinely blew the
      // 25s probe budget and got misclassified as `timeout` (a valid login read
      // as "not logged in"). Unauthenticated, agy prints "Please sign in to view
      // available models" and exits 0 — caught as auth_expired via the sign-in
      // pattern (also in AUTH_FAILURE_GUARD so the exit-0 isn't read as ok).
      return {
        command: executable,
        args: ['models'],
        env,
      };
    case 'grok':
      // `grok models` fetches the account's model list — fast, no LLM round-trip,
      // same shape as `agy models` / `amp usage`.
      //
      // KNOWN LIMIT, measured against grok 1.0.3: this probe detects MISSING
      // credentials, not INVALID ones. All three states exit 0. With no
      // credentials stdout leads with "You are not authenticated." (caught by
      // AUTH_FAILURE_GUARD above, classified auth_expired); with a key — valid or
      // bogus — it leads with "You are using XAI_API_KEY." either way. The only
      // observable difference for a bad key is that the model LIST falls back to
      // the built-in single entry instead of the server's, and a count is exactly
      // the kind of vendor-volatile value that must not be branched on. So a bad
      // key reports `ok` here and surfaces on the first real run instead.
      return {
        command: executable,
        args: ['models'],
        env,
      };
    default:
      throw new CliAuthProbeUnsupportedError(provider.name);
  }
}
