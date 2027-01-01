import { describe, expect, it } from 'vitest';
import {
  buildOutputTruncationMessage,
  isOutputTruncationMessage,
} from '../src/queues/cli-exec/failure-class.js';
import {
  formatCliErrorMessage,
  interpretCliFailure,
  type ExecutionOutcome,
} from '../src/queues/cli-exec-queue.js';

function outcome(partial: Partial<ExecutionOutcome>): ExecutionOutcome {
  return {
    exitCode: 1,
    rawOutput: null,
    parsedOutput: null,
    errorMessage: null,
    ...partial,
  };
}

describe('interpretCliFailure', () => {
  it('returns existing message unchanged on exit 0', () => {
    expect(interpretCliFailure(outcome({ exitCode: 0, errorMessage: 'x' }), 'claude-code')).toBe(
      'x',
    );
  });

  it('keeps the truncation headline whatever the partial reply says', () => {
    const errorMessage = buildOutputTruncationMessage('stream result');
    for (const scan of ['rate limit 429', 'HTTP 500', 'Invalid authentication credentials 401']) {
      const msg = interpretCliFailure(outcome({ errorMessage, providerErrorScan: scan }), 'grok');
      expect(isOutputTruncationMessage(msg)).toBe(true);
    }
  });

  it.each(['claude-code', 'codex', 'grok', 'zai'])(
    'points a %s key row at its API key on text and stream auth failures',
    (name) => {
      for (const result of [
        outcome({ rawOutput: 'Unauthorized 401' }),
        outcome({
          streamFailureClass: 'auth',
          streamErrorCode: 'authentication_failed',
          errorMessage: 'Not logged in · Please run /login',
        }),
      ]) {
        const envVars = name === 'codex' ? { OPENAI_BASE_URL: 'https://gateway.test' } : undefined;
        const msg = interpretCliFailure(result, name, 'api_key', envVars);
        expect(msg).toMatch(/CLI authentication failed .*check.*API key/i);
        expect(msg).not.toMatch(/sign in|log ?in/i);
        if (name === 'grok') expect(msg).toContain('credits');
        if (name === 'codex') expect(msg).toContain('gateway');
      }
    },
  );

  it('points a Codex row with its own model provider at the stored login', () => {
    const msg = interpretCliFailure(
      outcome({ errorMessage: 'HTTP 401' }),
      'codex',
      'api_key',
      { OPENAI_BASE_URL: 'https://gateway.test' },
      ['-c', 'model_provider="openai"'],
    );
    expect(msg).toContain('codex login');
    expect(msg).not.toContain('API key');
  });

  it('points a codex key row without a gateway at the stored login', () => {
    const msg = interpretCliFailure(outcome({ errorMessage: 'HTTP 401' }), 'codex', 'api_key');
    expect(msg).toContain('codex login');
    expect(msg).not.toContain('API key');
  });

  it('keeps the provider’s 403 explanation and caps it at 300 characters on a key row', () => {
    const errorMessage = 'HTTP 403 Forbidden: model unavailable in your region. ' + 'x'.repeat(300);
    const msg = interpretCliFailure(outcome({ errorMessage }), 'claude-code', 'api_key');
    expect(msg).toContain(` (${errorMessage.slice(0, 300)}…)`);
  });

  it('removes only the conflicting /login advice from a key failure', () => {
    const errorMessage = 'HTTP 403: missing model permission. Please run /login';
    const msg = interpretCliFailure(outcome({ errorMessage }), 'claude-code', 'api_key');
    expect(msg).toContain('(HTTP 403: missing model permission.)');
    expect(msg).not.toContain('/login');
  });

  it('keeps the original credentials hint for a local Ollama daemon', () => {
    expect(interpretCliFailure(outcome({ errorMessage: 'HTTP 403' }), 'ollama', 'api_key')).toBe(
      "CLI authentication failed — check this provider's credentials on the Haive providers page and then retry this step. (HTTP 403)",
    );
  });

  it('keeps account actions ahead of key advice and preserves subscription login guidance', () => {
    const held = outcome({ streamFailureClass: 'auth', streamErrorCode: 'account_on_hold' });
    expect(interpretCliFailure(held, 'claude-code', 'api_key')).toContain('account action');
    const failed = outcome({ streamFailureClass: 'auth' });
    expect(interpretCliFailure(failed, 'claude-code', 'subscription')).toBe(
      'CLI authentication failed — log in to claude-code from the Haive providers page (Test connection then Log in) and then retry this step.',
    );
    expect(interpretCliFailure(failed, 'codex', 'subscription')).toBe(
      'CLI authentication failed — run `codex login` in your terminal and then retry this step.',
    );
    expect(interpretCliFailure(failed, 'grok', 'subscription')).toBe(
      "CLI authentication failed — check this provider's credentials (the `XAI_API_KEY` secret, or sign in from the Haive " +
        'providers page) and confirm the xAI account still has credits — grok reports an exhausted ' +
        'or rejected key with the same "Not signed in" message it uses for no login, then retry this step.',
    );
  });

  it('detects 401 in raw stdout and points claude-code at the Haive providers page', () => {
    const result = outcome({
      rawOutput:
        'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
    });
    const msg = interpretCliFailure(result, 'claude-code');
    expect(msg).toMatch(/CLI authentication failed/);
    expect(msg).toMatch(/Haive providers page/);
    expect(msg).not.toMatch(/\/login/);
  });

  it.each(['zai', 'muse', null])('never sends %s to a terminal to sign in', (provider) => {
    const msg = interpretCliFailure(outcome({ rawOutput: 'Unauthorized 401' }), provider);
    expect(msg).toMatch(/CLI authentication failed/);
    expect(msg).not.toMatch(/in your terminal/);
  });

  it('detects "Invalid authentication credentials"', () => {
    const result = outcome({ errorMessage: 'Invalid authentication credentials' });
    const msg = interpretCliFailure(result, 'codex');
    expect(msg).toMatch(/codex login/);
  });

  // The real moderation refusal, MEASURED on codex/gpt-5.6-sol running an 08d adversarial-QA
  // seat. The headline classifies it content_filter; the HINT must not tell the user to wait for
  // recovery (it fell through to the server_error hint before this fix — exactly backwards).
  it('gives a content_filter refusal its own hint, not the server-error one', () => {
    const CONTENT_FILTER_OUT =
      '{"type":"error","message":"This content was flagged for possible cybersecurity risk. ' +
      'To get authorized for security work, join the Trusted Access for Cyber program."}';
    const msg = interpretCliFailure(
      outcome({ exitCode: 1, rawOutput: CONTENT_FILTER_OUT }),
      'codex',
    );
    expect(msg).toMatch(/refused the prompt \(content filter\)/);
    expect(msg).toMatch(/retrying will not help/);
    expect(msg).not.toMatch(/server error/);
    expect(msg).not.toMatch(/retry this task when it recovers/);
  });

  // VERBATIM tail of a real failing grok run. Its own init line reported
  // apiKeySource:"user" — the XAI_API_KEY reached the CLI and was used — and the account
  // was simply out of credits, yet grok emits the string it uses for "never logged in".
  const GROK_NOT_SIGNED_IN =
    '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":' +
    '["Not signed in. To authenticate without a browser, run:\\n  grok login --device-code' +
    '\\n\\nAlternatively, set the XAI_API_KEY environment variable or run `grok login` on a ' +
    'machine with a browser."]}\n' +
    'Error: Not signed in. To authenticate without a browser, run:\n  grok login --device-code\n';

  // VERBATIM xAI billing error, from the run that actually failed this way. It arrives on a
  // 403, so AUTH_RE claims it via `\b40[13]\b` unless the billing check runs first — and
  // RATE_LIMIT_RE never matches it ("spending limit" is not "usage limit", no `quota` token).
  const GROK_OUT_OF_CREDITS =
    'Error: Internal error: {\n  "message": "API error (status 403 Forbidden): permission-denied: ' +
    'Your team 92d549b8 has either used all available credits or reached its monthly spending ' +
    'limit. To continue making API requests, please purchase more credits or raise your ' +
    'spending limit."\n}';

  it('classifies an exhausted account as a QUOTA failure, not an auth failure', () => {
    // The defect this fixes: an out-of-credits account was reported as "CLI authentication
    // failed — re-authenticate your CLI in your terminal", which is both wrong (the
    // credentials are fine) and impossible to act on. It must read as a spend problem.
    // errorMessage, not rawOutput: that is where this arrived on the real invocation, and it
    // is also what formatAuthDetail excerpts, so the provider's own "purchase more credits"
    // wording reaches the user even though the headline is generic.
    const msg = interpretCliFailure(outcome({ errorMessage: GROK_OUT_OF_CREDITS }), 'grok');
    expect(msg).toMatch(/usage limit or quota is exhausted/);
    expect(msg).not.toMatch(/authentication failed/);
    expect(msg).not.toMatch(/re-authenticate/);
    expect(msg).toMatch(/purchase more credits/);
  });

  it('still classifies a plain 403 with no billing wording as auth', () => {
    // The billing check must not swallow ordinary permission failures — it runs first only
    // to win the 403 that names credits.
    const msg = interpretCliFailure(
      outcome({ rawOutput: '403 Forbidden permission_error' }),
      'codex',
    );
    expect(msg).toMatch(/authentication failed/);
  });

  it('gives grok an ACTIONABLE auth hint, not "re-authenticate your CLI"', () => {
    // grok's other degradation: a rejected credential reported as "Not signed in". That
    // phrase previously matched nothing, so the failure carried no classification at all and
    // was passed through raw. Now it classifies as auth and gets a hint naming both routes.
    const msg = interpretCliFailure(outcome({ rawOutput: GROK_NOT_SIGNED_IN }), 'grok');
    expect(msg).toMatch(/XAI_API_KEY/);
    expect(msg).toMatch(/credits/);
    expect(msg).not.toMatch(/re-authenticate your CLI in your terminal/);
  });

  it('covers both grok auth modes when the caller has only a provider name', () => {
    // grok takes either a secret or an in-Haive device login and a caller without
    // the row cannot tell which the failing run used.
    const msg = interpretCliFailure(outcome({ rawOutput: GROK_NOT_SIGNED_IN }), 'grok');
    expect(msg).toMatch(/Haive providers page/);
  });

  it('leaves other providers’ auth hints untouched', () => {
    // The override is keyed by name; nothing else may shift.
    expect(interpretCliFailure(outcome({ rawOutput: 'Unauthorized 401' }), 'codex')).toMatch(
      /codex login/,
    );
    expect(interpretCliFailure(outcome({ rawOutput: 'Unauthorized 401' }), 'antigravity')).toMatch(
      /Haive providers page/,
    );
  });

  it('points gemini at the GEMINI_API_KEY secret instead of a CLI login', () => {
    const result = outcome({ rawOutput: 'Unauthorized 401' });
    const msg = interpretCliFailure(result, 'gemini', 'api_key');
    expect(msg).toMatch(/CLI authentication failed/);
    expect(msg).toMatch(/GEMINI_API_KEY/);
    expect(msg).not.toMatch(/gemini auth login/);
  });

  it('falls back to generic hint when provider name is null', () => {
    // Was bare 'Unauthorized'. AUTH_RE no longer matches that on its own — see below.
    const result = outcome({ rawOutput: 'Unauthorized 401' });
    const msg = interpretCliFailure(result, null);
    expect(msg).toMatch(/check this provider's credentials on the Haive providers page/);
  });

  it('deliberately does NOT classify a bare auth adjective with no status code', () => {
    // A conscious trade, not an oversight. "unauthorized" and "unauthenticated" on their own
    // are indistinguishable from adversarial-QA prose, which is BUILT from that vocabulary —
    // MEASURED 2026-08-24, an 08d agent writing "the unauthenticated login wall" had its
    // healthy run reported as "CLI authentication failed, run codex login".
    //
    // Of the two possible errors the false POSITIVE is worse: it misdiagnoses a working system
    // and sends the operator to re-authenticate something that is fine. The false negative only
    // costs a less specific hint on a run that fails anyway. Real CLIs pair the adjective with a
    // status code or a sentence ('Unauthorized 401', 'You are not authenticated'), both of which
    // still classify.
    // Unclassified failures come back as an object rather than the auth string, so compare
    // over the serialised form instead of asserting on a shape this test does not own.
    expect(
      JSON.stringify(interpretCliFailure(outcome({ rawOutput: 'Unauthorized' }), null)),
    ).not.toMatch(/CLI authentication failed/);
  });

  it('headlines a rate-limit / quota failure as a fatal provider error', () => {
    const result = outcome({ errorMessage: 'rate limit exceeded' });
    const msg = interpretCliFailure(result, 'claude-code');
    expect(msg).toMatch(/Provider rate limit or quota exhausted/);
    expect(msg).toMatch(/rate limit exceeded/); // original detail preserved in the excerpt
  });

  it('headlines a 5xx server outage as a fatal provider error', () => {
    const result = outcome({ rawOutput: 'API Error: 503 Service Unavailable' });
    const msg = interpretCliFailure(result, 'claude-code');
    expect(msg).toMatch(/Provider server error/);
  });

  it('leaves an ordinary (non-fatal) failure untouched', () => {
    const result = outcome({ errorMessage: 'TypeError: x is not a function' });
    expect(interpretCliFailure(result, 'claude-code')).toBe('TypeError: x is not a function');
  });

  it('treats a killed process (exit 137) as stopped, not auth — even with auth-looking output', () => {
    const result = outcome({
      exitCode: 137,
      rawOutput: 'analysis: the CMS login flow returns 401 Unauthorized when the token is invalid',
    });
    const msg = interpretCliFailure(result, 'claude-code');
    expect(msg).toMatch(/stopped before it finished/);
    expect(msg).not.toMatch(/authentication failed/i);
    expect(msg).not.toMatch(/claude \/login/);
  });

  it('treats a null exit code (timeout/abort) as stopped', () => {
    const result = outcome({ exitCode: null, rawOutput: 'please login again' });
    expect(interpretCliFailure(result, 'claude-code')).toMatch(/stopped before it finished/);
  });

  it('treats SIGTERM (exit 143) as stopped', () => {
    expect(interpretCliFailure(outcome({ exitCode: 143 }), 'codex')).toMatch(/stopped/);
  });

  it('surfaces an antigravity quota failure that agy swallowed to exit 0 + empty output', () => {
    // agy reports quota/auth/5xx ONLY to its log while exiting 0 with empty output;
    // the captured log rides providerDiagnosticLog and is classified despite exit 0.
    const result = outcome({
      exitCode: 0,
      rawOutput: '',
      parsedOutput: null,
      providerDiagnosticLog:
        'I0710 16:10:11 10 server_oauth.go:212] applyAuthResult: email=x\n' +
        'E0710 16:10:20.298253 10 log.go:398] agent executor error: RESOURCE_EXHAUSTED (code 429): ' +
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 167h1m31s.',
    });
    const msg = interpretCliFailure(result, 'antigravity');
    expect(msg).toMatch(/Provider rate limit or quota exhausted/);
    expect(msg).toMatch(/Resets in 167h1m31s\./); // agy's reset ETA carried into the detail
  });

  it('does NOT classify antigravity when output is non-empty (transient 429 then success)', () => {
    // agy retried past a transient 429 and produced a real answer; the log still
    // mentions 429 but the run succeeded, so it must not be failed.
    const result = outcome({
      exitCode: 0,
      rawOutput: '{"agentQuestions":[],"explicitNoQuestions":true}',
      parsedOutput: { explicitNoQuestions: true },
      providerDiagnosticLog:
        'E0710 1 10 log.go:398] agent executor error: RESOURCE_EXHAUSTED (code 429): transient',
    });
    expect(interpretCliFailure(result, 'antigravity')).toBeNull();
  });

  it('does not misclassify antigravity on a healthy empty run with no fatal log line', () => {
    const result = outcome({
      exitCode: 0,
      rawOutput: '',
      providerDiagnosticLog: 'I0710 1 10 server.go:1] conversation done',
    });
    expect(interpretCliFailure(result, 'antigravity')).toBeNull();
  });

  it('caps the auth detail excerpt instead of dumping the whole blob', () => {
    const result = outcome({
      exitCode: 1,
      errorMessage: 'authentication_error ' + 'y'.repeat(2000),
    });
    const msg = interpretCliFailure(result, 'claude-code');
    expect(msg).toMatch(/CLI authentication failed/);
    expect(msg!.length).toBeLessThan(500);
  });
});

describe('formatCliErrorMessage', () => {
  it('returns null on exit 0 without spawn error', () => {
    expect(formatCliErrorMessage(0, '', '', undefined)).toBeNull();
  });

  it('returns spawn error regardless of exit code', () => {
    expect(formatCliErrorMessage(0, 'ignored', 'ignored', 'timeout')).toBe('timeout');
    expect(formatCliErrorMessage(1, 'ignored', 'ignored', 'crash')).toBe('crash');
  });

  it('prefers trimmed stderr when non-empty', () => {
    expect(formatCliErrorMessage(1, '  bad stuff\n', 'ignored', undefined)).toBe('bad stuff');
  });

  it('falls back to stdout tail when stderr is empty (API error on stdout)', () => {
    const stdout =
      'API Error: {"type":"error","error":{"message":"Operation failed","code":"500"}}';
    expect(formatCliErrorMessage(1, '   \n', stdout, undefined)).toBe(stdout);
  });

  it('falls back to generic message when both streams empty', () => {
    expect(formatCliErrorMessage(137, '', '', undefined)).toBe('cli exited with code 137');
  });

  it('handles null exit code (killed/timeout with no spawn error)', () => {
    expect(formatCliErrorMessage(null, '', '', undefined)).toBe('cli exited with code unknown');
  });

  it('caps stderr tail at 2000 chars', () => {
    const big = 'x'.repeat(3000);
    const out = formatCliErrorMessage(1, big, '', undefined);
    expect(out).not.toBeNull();
    expect(out!.length).toBe(2000);
  });

  // The claude binary logs structured diagnostics for its own internal side queries
  // (conversation titling and similar). They are not the run's outcome — the binary
  // carries on and the session starts — but stderr outranks stdout here, so one of
  // them would bury the real failure. Observed on an OpenRouter task: the step
  // reported `unrecognized_model … generate_session_title` while the actual cause
  // was a 400 on the main request, which sent the diagnosis the wrong way.
  it('ignores a side-query diagnostic so the real API error on stdout wins', () => {
    const stderr =
      '[claude-code:unrecognized_model] {"model":"qwen/qwen3.8-27b","query_source":"generate_session_title"}';
    const stdout = 'API Error: 400 Provider returned error';
    expect(formatCliErrorMessage(1, stderr, stdout, undefined)).toBe(stdout);
  });

  it('still reports a bracketed stderr line that is NOT a side-query diagnostic', () => {
    // No `query_source`, so it describes the run itself and must survive.
    const stderr = '[claude-code:auth_error] {"model":"x"}';
    expect(formatCliErrorMessage(1, stderr, 'ignored stdout', undefined)).toBe(stderr);
  });

  it('keeps surrounding stderr lines while dropping only the diagnostic', () => {
    const stderr = [
      '[claude-code:unrecognized_model] {"query_source":"generate_session_title"}',
      'real failure on stderr',
    ].join('\n');
    expect(formatCliErrorMessage(1, stderr, '', undefined)).toBe('real failure on stderr');
  });

  it('falls back to the generic message when the diagnostic was the only output', () => {
    const stderr = '[claude-code:unrecognized_model] {"query_source":"generate_session_title"}';
    expect(formatCliErrorMessage(1, stderr, '', undefined)).toBe('cli exited with code 1');
  });
});
