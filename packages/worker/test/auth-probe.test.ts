import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AUTH_PROBE_MESSAGE_LIMIT,
  buildAuthProbeCommand,
  CliAuthProbeUnsupportedError,
  classifyAuthProbeOutput,
  detectAmpCreditsWarning,
  isAuthProbeSupported,
} from '../src/cli-adapters/auth-probe.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

function makeProvider(
  overrides: Partial<CliProviderRecord> & Pick<CliProviderRecord, 'id' | 'name'>,
): CliProviderRecord {
  const now = new Date();
  return {
    id: overrides.id,
    userId: overrides.userId ?? 'user-1',
    name: overrides.name,
    label: overrides.label ?? `${overrides.name}`,
    executablePath: overrides.executablePath ?? null,
    wrapperPath: overrides.wrapperPath ?? null,
    envVars: overrides.envVars ?? null,
    cliArgs: overrides.cliArgs ?? null,
    supportsSubagents: overrides.supportsSubagents ?? false,
    authMode: overrides.authMode ?? 'subscription',
    enabled: overrides.enabled ?? true,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  } as CliProviderRecord;
}

describe('detectAmpCreditsWarning', () => {
  // Verbatim `amp usage` output from a real free account that failed `amp -x`.
  const ZERO_BALANCE =
    'Signed in as martin.ambrus.bb@gmail.com\n' +
    'Workspace activit: $0 remaining - https://ampcode.com/workspaces/activit\n';

  it('warns on a $0 spendable balance', () => {
    const warning = detectAmpCreditsWarning(ZERO_BALANCE);
    expect(warning).toMatch(/add credits/i);
    expect(warning).toMatch(/ampcode\.com\/pay/);
  });

  it('warns on $0.00 with decimals', () => {
    expect(detectAmpCreditsWarning('Workspace x: $0.00 remaining')).not.toBeNull();
  });

  it('stays silent when a positive balance remains', () => {
    expect(detectAmpCreditsWarning('Workspace x: $10.00 remaining - url')).toBeNull();
  });

  it('stays silent for multi-workspace output with any positive balance', () => {
    const out = 'Workspace a: $0 remaining\nWorkspace b: $5 remaining';
    expect(detectAmpCreditsWarning(out)).toBeNull();
  });

  it('stays silent (fails open) when no balance line is present', () => {
    expect(detectAmpCreditsWarning('Signed in as someone@example.com')).toBeNull();
  });
});

describe('classifyAuthProbeOutput', () => {
  it('returns ok when exit code is 0 and no auth tokens matched', () => {
    const result = classifyAuthProbeOutput({
      stdout: 'pong\n',
      stderr: '',
      exitCode: 0,
    });
    expect(result.status).toBe('ok');
  });

  it.each([
    ['401 Unauthorized', 'auth_expired', 'credentials expired — please sign in again'],
    ['403 Forbidden', 'auth_denied', 'authentication required — please sign in'],
  ])('matches advice to the row for %s without changing status', (reason, status, login) => {
    const secret = randomBytes(24).toString('hex');
    const result = { stdout: '', stderr: reason + ' ' + secret, exitCode: 1 };
    const codex = { providerName: 'codex', authMode: 'api_key' } as const;
    expect(classifyAuthProbeOutput(result, codex)).toEqual({ status, message: login });
    const gateway = { ...codex, envVars: { OPENAI_BASE_URL: 'https://gateway.test' } };
    expect(
      classifyAuthProbeOutput(result, { ...gateway, cliArgs: ['-c', 'model_provider="openai"'] }),
    ).toEqual({ status, message: login });
    const key = classifyAuthProbeOutput(result, gateway);
    expect(key.status).toBe(status);
    expect(key.message).toMatch(/check.*API key.*gateway/i);
    expect(key.message).not.toMatch(/sign in|log ?in/i);
    expect(key.message.includes(secret)).toBe(false);
    expect(classifyAuthProbeOutput(result, { authMode: 'subscription' })).toEqual({
      status,
      message: login,
    });
  });

  it('keeps rate limits distinct on key rows', () => {
    expect(
      classifyAuthProbeOutput(
        { stdout: '', stderr: 'HTTP 429', exitCode: 1 },
        { authMode: 'api_key' },
      ),
    ).toEqual({
      status: 'rate_limited',
      message: 'rate limited by provider',
    });
  });

  it('detects 401 unauthorized as auth_expired', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr: 'Error: 401 Unauthorized — token expired',
      exitCode: 1,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('detects 403 forbidden as auth_denied', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr: '403 Forbidden: access denied',
      exitCode: 1,
    });
    expect(result.status).toBe('auth_denied');
  });

  it('detects gemini FatalAuthenticationError as auth_denied', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr:
        'YOLO mode is enabled. All tool calls will be automatically approved.\nError authenticating: FatalAuthenticationError: Manual authorization is required but the current session is non-interactive. Please run the Gemini CLI in an interactive terminal to log in, provide a GEMINI_API_KEY, or ensure Application Default Credentials are configured.',
      exitCode: 41,
    });
    expect(result.status).toBe('auth_denied');
  });

  it('detects ENOTFOUND as network_error', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr: 'getaddrinfo ENOTFOUND api.anthropic.com',
      exitCode: 1,
    });
    expect(result.status).toBe('network_error');
  });

  it('detects 429 rate_limited', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr: '429 Too Many Requests',
      exitCode: 1,
    });
    expect(result.status).toBe('rate_limited');
  });

  it('flags timeout when timedOut true', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr: '',
      exitCode: -1,
      timedOut: true,
    });
    expect(result.status).toBe('timeout');
  });

  it('keeps the Node crash above frames and port numbers on Codex', () => {
    const stderr =
      "TypeError: Cannot read properties of undefined (reading 'model')\n    at run (/dist/index.js:453:11)\n    at connect (localhost:443)";
    expect(
      classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }, { providerName: 'codex' })
        .message,
    ).toBe(stderr);
  });

  it('ranks Codex HTTP status above structured errors and structured errors above logs', () => {
    const log = 'ERROR codex_core::skills: failed to load skill';
    const message = 'The model does not exist';
    const event = JSON.stringify({ type: 'turn.failed', error: { message } });
    const status = 'HTTP 502 Bad Gateway';
    for (const [stderr, stdout, expected] of [
      [log, event, message],
      [event, log, message],
      [event, status, status],
      [status, event, status],
    ] as const) {
      expect(
        classifyAuthProbeOutput({ stderr, stdout, exitCode: 1 }, { providerName: 'codex' }).message,
      ).toBe(expected);
    }
  });

  it('starts the capped Codex message at the error after a long warning', () => {
    const error = 'Error: model not supported';
    const stderr = 'WARN failed to refresh models'.padEnd(280, '.') + '\n' + error;
    const result = classifyAuthProbeOutput(
      { stderr, stdout: '', exitCode: 1 },
      { providerName: 'codex', messageLimit: error.length },
    );
    expect(result.message).toBe(error);
  });

  it.each([
    'Error: could not load config.toml\n  TOML parse error at line 3, column 5',
    'Error: failed to initialize model provider\nCaused by:\n  0: missing field `base_url`\n  1: config error',
    'Error: model not supported\n2026-12-26T00:00:00.1Z  WARN failed to flush rollout',
    'Error: model not supported\n2026-12-26T00:00:00.1Z ERROR failed to shut down',
    'Error: model not supported\nIf this error persists, contact your administrator',
  ])('keeps the first Codex error and its following lines in %s', (stderr) => {
    expect(
      classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }, { providerName: 'codex' })
        .message,
    ).toBe(stderr);
  });

  it('keeps the first Codex error on stderr when stdout reports a cleanup failure', () => {
    const stderr = 'Error: model not supported';
    expect(
      classifyAuthProbeOutput(
        { stderr, stdout: 'cleanup failed', exitCode: 1 },
        { providerName: 'codex' },
      ).message,
    ).toBe(stderr);
  });

  it('prefers a plain Codex error to earlier timestamped logs', () => {
    const error = 'Error: model not supported';
    const stderr = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR']
      .map((level) => `2026-12-26T00:00:00.1Z  ${level} failed to load skill`)
      .concat(error)
      .join('\n');
    expect(
      classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }, { providerName: 'codex' })
        .message,
    ).toBe(error);
  });

  it('starts at the first ERROR log when Codex has no plain error', () => {
    const logs = '2026-12-26T00:00:00Z ERROR model not supported\nERROR failed to shut down';
    const stderr = `DEBUG failed to load skill\n${logs}`;
    expect(
      classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }, { providerName: 'codex' })
        .message,
    ).toBe(logs);
  });

  it('reads nested Codex errors without copying other event fields', () => {
    const stdout = JSON.stringify({
      type: 'error',
      error: { message: 'model not found' },
      detail: 'ignored',
    });
    expect(
      classifyAuthProbeOutput({ stderr: 'startup', stdout, exitCode: 1 }, { providerName: 'codex' })
        .message,
    ).toBe('model not found');
  });

  it.each(['HTTP 502', 'status 502', '502 Bad Gateway'])(
    'keeps the refusal and following lines for %s',
    (status) => {
      const refusal = `${status}\n  Try another model on port 443`;
      const stderr = `Warning: startup failed\n${refusal}`;
      expect(
        classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }, { providerName: 'codex' })
          .message,
      ).toBe(refusal);
    },
  );

  it('keeps the original trimmed stderr or stdout for other providers', () => {
    const text =
      'Reading additional input from stdin...\n  Failure\nSee https://help.example/guide';
    const stdout = '{"type":"error","error":{"message":"model not found"}}';
    for (const stderr of [`  ${text}\n`, ' ']) {
      expect(
        classifyAuthProbeOutput({ stderr, stdout, exitCode: 1 }, { providerName: 'gemini' })
          .message,
      ).toBe(stderr.trim() || stdout);
    }
  });

  it.each([
    'https://example.test/cb#access_token=TOKEN',
    'https://example.test/cb#other=TOKEN',
    'https://example.test/?TOKEN',
    'https://user:pa"TOKEN@example.test/help',
  ])('masks unknown URL credentials in %s', (template) => {
    const key = randomBytes(16).toString('hex');
    const stderr = `See ${template.replace('TOKEN', key)} for details`;
    expect(classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }).message).toBe(
      'See [url] for details',
    );
  });

  it('keeps help links and masks URL credentials and known secrets before clipping', () => {
    const key = randomBytes(16).toString('hex');
    const stderr = `See https://example.test/help https://user:${key}@example.test https://example.test/?key=${key} https://example.test/${key}`;
    const result = classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }, { secrets: [key] });
    expect(result.message).toBe(
      'See https://example.test/help [url] https://example.test/?key=[redacted] https://example.test/[redacted]',
    );
  });

  it('prefers the gateway refusal to codex startup chatter on either stream', () => {
    const chatter = 'Warning: -c is deprecated\nReading additional input from stdin...';
    const message = 'unexpected status 502 Bad Gateway';
    for (const [stderr, stdout] of [
      [chatter, JSON.stringify({ type: 'turn.failed', error: { message } })],
      [chatter + '\n' + message, ''],
      [chatter, message],
    ] as const) {
      expect(
        classifyAuthProbeOutput({ stderr, stdout, exitCode: 1 }, { providerName: 'codex' }),
      ).toEqual({
        status: 'unknown_error',
        message,
      });
    }
  });

  it('keeps a refusal about a deprecated model', () => {
    const stderr = 'HTTP 400: model deprecated';
    expect(
      classifyAuthProbeOutput({ stderr, stdout: '', exitCode: 1 }, { providerName: 'codex' })
        .message,
    ).toBe(stderr);
  });

  it('keeps bearer credentials, URLs and non-error JSONL fields out of the message', () => {
    const key = randomBytes(16).toString('hex');
    const stdout = [
      JSON.stringify({ type: 'item.completed', item: { text: key } }),
      JSON.stringify({
        type: 'error',
        message: `HTTP 400 Bearer ${key} https://example.test/?token=${key}`,
        detail: key,
      }),
    ].join('\n');
    const result = classifyAuthProbeOutput(
      { stderr: '', stdout, exitCode: 1 },
      { providerName: 'codex' },
    );
    expect(result.message).toBe('HTTP 400 Bearer [redacted] [url]');
  });

  it('clips the selected error to the injected limit', () => {
    expect(AUTH_PROBE_MESSAGE_LIMIT).toBe(300);
    expect(
      classifyAuthProbeOutput(
        {
          stderr: 'Reading additional input from stdin...',
          stdout: 'Error: model unavailable',
          exitCode: 1,
        },
        { providerName: 'codex', messageLimit: 12 },
      ).message,
    ).toBe('Error: model');
  });

  it('falls back to unknown_error for unrecognised failures', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr: 'some weird crash',
      exitCode: 7,
    });
    expect(result.status).toBe('unknown_error');
  });

  it('detects please run claude /login prompt', () => {
    const result = classifyAuthProbeOutput({
      stdout: 'Please run claude /login to authenticate',
      stderr: '',
      exitCode: 1,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('detects "Not logged in · Please run /login" claude output', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr: 'Not logged in · Please run /login',
      exitCode: 1,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('detects bare /login mention', () => {
    const result = classifyAuthProbeOutput({
      stdout: 'Run /login first',
      stderr: '',
      exitCode: 1,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('treats exit 0 with 401 text as auth_expired (guard)', () => {
    const result = classifyAuthProbeOutput({
      stdout: 'Warning: 401 unauthorized, cached reply returned',
      stderr: '',
      exitCode: 0,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('treats gemini folder-trust override warnings as ok when no auth failure', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr:
        'YOLO mode is enabled. All tool calls will be automatically approved. Approval mode overridden to "default" because the current folder is not trusted.',
      exitCode: 1,
    });
    expect(result.status).toBe('ok');
  });

  it('still flags auth_denied when trust warning coincides with FatalAuthenticationError', () => {
    const result = classifyAuthProbeOutput({
      stdout: '',
      stderr:
        'YOLO mode is enabled. Approval mode overridden to "default" because the current folder is not trusted.\nError authenticating: FatalAuthenticationError: Manual authorization is required',
      exitCode: 41,
    });
    expect(result.status).toBe('auth_denied');
  });

  it('classifies gemini "Please set an Auth method" as auth_expired', () => {
    const result = classifyAuthProbeOutput({
      stdout: 'YOLO mode is enabled. All tool calls will be automatically approved.',
      stderr:
        'Please set an Auth method in your /home/node/.gemini/settings.json or specify one of the following environment variables before running: GEMINI_API_KEY, GOOGLE_GENAI_USE_VERTEXAI, GOOGLE_GENAI_USE_GCA',
      exitCode: 41,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('classifies antigravity "Authentication required" as auth_expired even on exit 0', () => {
    const result = classifyAuthProbeOutput({
      stdout:
        'Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/o/oauth2/auth?client_id=...',
      stderr: '',
      exitCode: 0,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('classifies antigravity "Please sign in to view available models" (agy models, exit 0) as auth_expired', () => {
    const result = classifyAuthProbeOutput({
      stdout:
        'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.',
      stderr: '',
      exitCode: 0,
    });
    expect(result.status).toBe('auth_expired');
  });

  it('classifies an authenticated `agy models` model list (exit 0) as ok', () => {
    const result = classifyAuthProbeOutput({
      stdout: 'gemini-2.5-pro\ngemini-2.5-flash\nclaude-sonnet-4\n',
      stderr: '',
      exitCode: 0,
    });
    expect(result.status).toBe('ok');
  });
});

describe('buildAuthProbeCommand', () => {
  it('builds claude-code spec with -p flag', () => {
    const spec = buildAuthProbeCommand(makeProvider({ id: '1', name: 'claude-code' }), 'claude');
    expect(spec.command).toBe('claude');
    expect(spec.args).toContain('-p');
    expect(spec.args).toContain('respond with the single word pong');
    expect(spec.args).toContain('--output-format');
  });

  // Was `exec --skip-git-repo-check <prompt>` — a full agentic round-trip that blew the 25s
  // probe budget, so a provider whose credentials had just been written reported `timeout` and
  // the UI asked the user to sign in again. Same failure the antigravity probe already fixed.
  it('builds codex spec from login status, not an agentic run', () => {
    const spec = buildAuthProbeCommand(makeProvider({ id: '2', name: 'codex' }), 'codex');
    expect(spec.command).toBe('codex');
    expect(spec.args).toEqual(['login', 'status']);
    expect(spec.args).not.toContain('exec');
  });

  // Both MEASURED against codex-cli 0.147.0 as the sandbox user (uid 1000).
  it('reads codex logged-in output as ok', () => {
    expect(
      classifyAuthProbeOutput({ stdout: 'Logged in using ChatGPT\n', stderr: '', exitCode: 0 })
        .status,
    ).toBe('ok');
  });

  it('reads codex logged-out output as auth_expired, not unknown_error', () => {
    expect(
      classifyAuthProbeOutput({ stdout: '', stderr: 'Not logged in\n', exitCode: 1 }).status,
    ).toBe('auth_expired');
  });

  // The guard keeps an exit-0 CLI that prints its logged-out line from short-circuiting to ok.
  it('does not read a logged-out line on exit 0 as ok', () => {
    expect(
      classifyAuthProbeOutput({ stdout: 'Not logged in\n', stderr: '', exitCode: 0 }).status,
    ).toBe('auth_expired');
  });

  it('builds gemini spec with -p and --yolo and trusts workspace via env', () => {
    const spec = buildAuthProbeCommand(makeProvider({ id: '3', name: 'gemini' }), 'gemini');
    expect(spec.command).toBe('gemini');
    expect(spec.args).toContain('-p');
    expect(spec.args).toContain('respond with the single word pong');
    expect(spec.args).toContain('--output-format');
    expect(spec.args).toContain('--yolo');
    expect(spec.env?.GEMINI_CLI_TRUST_WORKSPACE).toBe('true');
  });

  it('builds antigravity spec with the fast `models` auth check', () => {
    const spec = buildAuthProbeCommand(makeProvider({ id: '5', name: 'antigravity' }), 'agy');
    expect(spec.command).toBe('agy');
    expect(spec.args).toEqual(['models']);
  });

  it('throws CliAuthProbeUnsupportedError for zai', () => {
    expect(() => buildAuthProbeCommand(makeProvider({ id: '4', name: 'zai' }), 'claude')).toThrow(
      CliAuthProbeUnsupportedError,
    );
  });
});

describe('isAuthProbeSupported', () => {
  it('is true for claude-code, codex, gemini, amp, antigravity; false for zai', () => {
    expect(isAuthProbeSupported('claude-code')).toBe(true);
    expect(isAuthProbeSupported('codex')).toBe(true);
    expect(isAuthProbeSupported('gemini')).toBe(true);
    expect(isAuthProbeSupported('amp')).toBe(true);
    expect(isAuthProbeSupported('antigravity')).toBe(true);
    expect(isAuthProbeSupported('zai')).toBe(false);
  });
});
