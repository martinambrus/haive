'use client';

import { useState } from 'react';
import {
  type CliAuthMode,
  type CliAuthStatus,
  type CliProbePathResult,
  type CliProbeResult,
  type CliProviderName,
} from '@/lib/api-client';
import { Badge, Button, FormError } from '@/components/ui';
import { runCliProbe, type QueuedJobPhase } from '@/lib/cli-jobs';
import { useCliLogin } from '@/lib/use-cli-login';
import { CLI_LOGIN_PROVIDERS, cliLoginOffered } from '@/lib/usage-reconnect';

interface CliProviderTestProps {
  providerId: string;
  providerName: CliProviderName;
  providerLabel: string;
  blockMessage?: string | null;
  /** Why Log in cannot start now (its sandbox image is not usable). Unlike `blockMessage`, unsaved
   *  form edits never set it: a login does not read the saved configuration. */
  loginBlockMessage?: string | null;
  /** The poller found this provider's usage token dead. Reveals Log in on its own, because a
   *  rejected token is already the evidence a Test would go and fetch — and this is where the
   *  reconnect prompts deep-link to, so the button has to be here when they arrive. */
  needsUsageReconnect?: boolean;
  /** The provider row's stored auth status. Decides Log in until a Test result replaces it. */
  rowAuthStatus?: CliAuthStatus | null;
  /** Only a subscription row's stored status can offer Log in; see `cliLoginOffered`. */
  rowAuthMode: CliAuthMode;
  // Fired after a successful interactive CLI login wrote a new encrypted
  // secret. Parent uses this to re-fetch the sibling form's secret list.
  onLoginCompleted?: () => void;
}

const LOGIN_RECOVERABLE: CliAuthStatus[] = [
  'auth_expired',
  'auth_denied',
  'unknown_error',
  'timeout',
];

const AUTH_STATUS_LABEL: Record<CliAuthStatus, string> = {
  unknown: 'unknown',
  ok: 'authenticated',
  auth_expired: 'login expired',
  auth_denied: 'login denied',
  rate_limited: 'rate limited',
  network_error: 'network error',
  timeout: 'timeout',
  unknown_error: 'error',
};

function authBadgeVariant(status: CliAuthStatus): 'success' | 'warning' | 'error' | 'default' {
  if (status === 'ok') return 'success';
  if (status === 'rate_limited' || status === 'network_error') return 'warning';
  if (status === 'unknown') return 'default';
  return 'error';
}

export function CliProviderTest({
  providerId,
  providerName,
  providerLabel,
  blockMessage,
  loginBlockMessage,
  needsUsageReconnect,
  rowAuthStatus,
  rowAuthMode,
  onLoginCompleted,
}: CliProviderTestProps) {
  const [testing, setTesting] = useState(false);
  const [phase, setPhase] = useState<QueuedJobPhase>('queued');
  const [result, setResult] = useState<CliProbeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const blocked = Boolean(blockMessage);
  const { requireCliLogin } = useCliLogin();

  async function runTest() {
    setError(null);
    setPhase('queued');
    setTesting(true);
    try {
      const probeResult = await runCliProbe(providerId, setPhase);
      setResult(probeResult);
      return probeResult;
    } catch (err) {
      setError((err as Error).message ?? 'Test failed');
      return null;
    } finally {
      setTesting(false);
    }
  }

  async function handleTest() {
    setResult(null);
    await runTest();
  }

  function handleLogin() {
    requireCliLogin({
      providerId,
      providerLabel,
      providerName,
      onComplete: (res) => {
        setResult(res);
        // Login wrote a new CLAUDE_CODE_OAUTH_TOKEN secret; notify the parent
        // so the sibling form refetches its secret list.
        onLoginCompleted?.();
      },
    });
  }

  const cliAuthStatus = result?.cli?.authStatus;
  const showLogin = cliLoginOffered({
    name: providerName,
    authMode: rowAuthMode,
    testStatus: cliAuthStatus,
    rowStatus: rowAuthStatus,
    usageTokenDead: needsUsageReconnect === true,
  });

  return (
    <div className="flex flex-col gap-4">
      <FormError message={error} />

      <p className="text-sm text-neutral-400">
        Runs <code className="font-mono text-neutral-300">--version</code> against the provider's
        CLI binary inside the sandbox image; CLIs that ship a non-interactive auth check
        (claude-code, codex, gemini, amp) also get an auth probe. The probe shares the CLI queue
        with running agents, so it can stay queued for a few minutes while they finish.
      </p>

      {blockMessage && (
        <div className="rounded-md border border-amber-500/40 bg-amber-950/30 p-3 text-xs text-amber-300">
          {blockMessage}
        </div>
      )}

      <div className="flex gap-2">
        <Button onClick={handleTest} disabled={testing || blocked}>
          {testing ? (phase === 'queued' ? 'Queued...' : 'Testing...') : 'Test connection'}
        </Button>
        {showLogin && (
          <Button
            variant="secondary"
            onClick={handleLogin}
            disabled={testing || Boolean(loginBlockMessage)}
            title={loginBlockMessage ?? undefined}
          >
            Log in
          </Button>
        )}
      </div>

      {result && (
        <div className="flex flex-col gap-3 border-t border-neutral-800 pt-4">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-neutral-100">Overall:</span>
            <Badge variant={result.ok ? 'success' : 'error'}>{result.ok ? 'OK' : 'FAILED'}</Badge>
            <span className="text-xs text-neutral-500">mode: {result.targetMode}</span>
          </div>

          {result.cli && (
            <PathResultRow
              label="CLI path"
              res={result.cli}
              providerName={providerName}
              authMode={rowAuthMode}
              onLogin={handleLogin}
              loginBlockMessage={loginBlockMessage}
            />
          )}
        </div>
      )}
    </div>
  );
}

function PathResultRow({
  label,
  res,
  providerName,
  authMode,
  onLogin,
  loginBlockMessage,
}: {
  label: string;
  res: CliProbePathResult;
  providerName: CliProviderName;
  authMode: CliAuthMode;
  onLogin: () => void;
  loginBlockMessage?: string | null;
}) {
  const loginPrompt =
    !res.ok &&
    res.authStatus &&
    // Keep an API-key gateway's refusal visible when the probe cannot classify it.
    !(authMode === 'api_key' && res.authStatus === 'unknown_error') &&
    CLI_LOGIN_PROVIDERS.includes(providerName) &&
    LOGIN_RECOVERABLE.includes(res.authStatus);
  return (
    <div className="rounded-md border border-neutral-800 bg-neutral-900/50 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-neutral-200">{label}</span>
        <Badge variant={res.ok ? 'success' : 'error'}>{res.ok ? 'OK' : 'FAIL'}</Badge>
        {res.authStatus && (
          <Badge variant={authBadgeVariant(res.authStatus)}>
            {AUTH_STATUS_LABEL[res.authStatus]}
          </Badge>
        )}
        {typeof res.durationMs === 'number' && (
          <span className="text-xs text-neutral-500">{res.durationMs} ms</span>
        )}
      </div>
      {loginPrompt ? (
        <p className="mt-2 text-sm text-amber-300">
          Not logged in. Click the{' '}
          <button
            type="button"
            onClick={onLogin}
            disabled={Boolean(loginBlockMessage)}
            title={loginBlockMessage ?? undefined}
            className="font-semibold text-amber-200 underline underline-offset-2 hover:text-amber-100 disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
          >
            Log in
          </button>{' '}
          button above to start an interactive login session.
        </p>
      ) : (
        <>
          {res.authMessage && res.authMessage !== res.error && (
            <p className="mt-2 text-xs text-neutral-400">
              <span className="font-semibold text-neutral-300">auth:</span> {res.authMessage}
            </p>
          )}
          {res.warning && (
            <p className="mt-2 rounded-md border border-amber-500/40 bg-amber-950/30 p-2 text-xs text-amber-300">
              {res.warning}
            </p>
          )}
          {res.ok && res.detail && (
            <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs text-neutral-300">
              {res.detail}
            </pre>
          )}
          {!res.ok && res.error && (
            <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs text-red-400">
              {res.error}
            </pre>
          )}
        </>
      )}
    </div>
  );
}
