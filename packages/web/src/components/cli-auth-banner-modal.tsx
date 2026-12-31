'use client';
import { Dialog } from '@/components/dialog';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import '@xterm/xterm/css/xterm.css';
import { Button, FormError } from '@/components/ui';
import { apiWebSocketUrl, type CliProbeResult, type CliProviderName } from '@/lib/api-client';
import { usePendingCliCopy } from '@/lib/use-pending-cli-copy';
import { describeSlotHolders } from '@/components/cli-slot-wait';
import { CLI_LOGIN_CLOSE_CODES } from '@haive/shared/constants';
import { runCliProbe } from '@/lib/cli-jobs';
import { loginRefusalReason } from '@/lib/cli-image-build';

interface CliAuthBannerModalProps {
  open: boolean;
  providerId: string;
  providerLabel: string;
  providerName: CliProviderName;
  onClose: () => void;
  onLoginComplete?: (result: CliProbeResult) => void;
}

type Phase =
  | 'connecting'
  | 'starting'
  | 'awaiting-token'
  | 'awaiting-approval'
  | 'submitting'
  | 'success'
  | 'saved'
  | 'error';

// Mirrors the set of the same name in @haive/shared, which web must not import.
// Only the DEFAULT until the auth-url frame arrives: amp ships both login
// shapes and the CLI version is a user pin, so the server resolves that session
// from the URL the CLI printed and sends the answer as `tokenPaste`.
const TOKEN_PASTE_PROVIDERS: ReadonlySet<CliProviderName> = new Set<CliProviderName>([
  'claude-code',
  'antigravity',
]);

// A CLI can swallow stdin before it prints the OAuth URL (gemini did in
// folder-trust mode, back when it had a login here), leaving the modal stuck on
// "Waiting for sign-in URL...". If the URL hasn't arrived after
// URL_WAIT_TIMEOUT_MS, we tear the WS down and reconnect, up to
// MAX_URL_WAIT_ATTEMPTS times. After that we surface a hard error with a manual
// retry button.
const MAX_URL_WAIT_ATTEMPTS = 3;
const URL_WAIT_TIMEOUT_MS = 30_000;

// Upper bound on phase 'success' ("testing and saving credentials..."). The server runs the
// post-login probe (<=30s) then sends 'saved'. If that frame is lost (WS closed
// mid-probe -> dropped wsSend), the modal would otherwise hang here forever.
const SUCCESS_SAVE_TIMEOUT_MS = 40_000;

// Debug toggle: when true, antigravity's login modal renders agy's live TUI in
// an xterm. The normal flow is field-only (the server sizes the PTY so agy emits
// the OAuth URL without a client terminal). Set true only to inspect the TUI.
const ANTIGRAVITY_DEBUG_TERMINAL = false;

// The sign-in URL is scraped out of the CLI's stdout, so it reaches the browser
// as provider-controlled text rather than something this app composed. React
// does not sanitize `href`, which would make a `javascript:` or `data:` value a
// click-to-execute script in the "Open the sign-in page" links. Only an http(s)
// URL is ever handed to those anchors; anything else is dropped and the modal
// falls through to its existing "waiting for sign-in URL" timeout path.
function safeAuthUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

export function CliAuthBannerModal({
  open,
  providerId,
  providerLabel,
  providerName,
  onClose,
  onLoginComplete,
}: CliAuthBannerModalProps) {
  const wsRef = useRef<WebSocket | null>(null);
  const {
    provider: cliClipboard,
    pendingChars: cliPendingChars,
    copied: cliCopied,
    copyPending,
  } = usePendingCliCopy();
  const termRef = useRef<XTerm | null>(null);
  const termMountRef = useRef<HTMLDivElement | null>(null);
  const [phase, setRenderedPhase] = useState<Phase>('connecting');
  const phaseRef = useRef<Phase>('connecting');
  // Every transition updates the socket's view immediately, before React renders.
  const changePhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setRenderedPhase(next);
  }, []);
  /** Non-null while a cli-exec job this dialog started is waiting for a free slot. */
  const [queueWait, setQueueWait] = useState<{
    running: number;
    agents: number;
    service: number;
    ahead: number;
  } | null>(null);
  /** One line from the api while the provider's sandbox image builds ahead of the login. */
  const [statusLine, setStatusLine] = useState<string | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [savedResult, setSavedResult] = useState<CliProbeResult | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  /** The SIGN-IN succeeded and only its verification did not come back. Kept as its own flag
   *  rather than read off `error`, because the error copy is display text: keying the button on
   *  wording would silently restart a full OAuth login the day someone rewords it. */
  const [verifyOnly, setVerifyOnly] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [urlAttempt, setUrlAttempt] = useState(1);
  /** The flow the server resolved for this session, null until the auth-url
   *  frame. Overrides TOKEN_PASTE_PROVIDERS, which cannot see the CLI version. */
  const [tokenPasteFlow, setTokenPasteFlow] = useState<boolean | null>(null);

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let refusalCode: number | undefined;
    changePhase('connecting');
    setAuthUrl(null);
    setDeviceCode(null);
    setToken('');
    setError(null);
    setSavedResult(null);
    setQueueWait(null);
    setStatusLine(null);
    setVerifyOnly(false);
    setVerifying(false);
    setTokenPasteFlow(null);

    const ws = new WebSocket(apiWebSocketUrl(`/cli-login-banner/${providerId}`));
    wsRef.current = ws;

    const connectTimeout = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        changePhase('error');
        setError('Connection timed out. Close and try again.');
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    }, 15_000);

    ws.onopen = () => {
      clearTimeout(connectTimeout);
    };

    ws.onmessage = (ev) => {
      if (disposed) return;
      let msg: { type?: string; [k: string]: unknown } | null = null;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      } catch {
        return;
      }
      if (!msg) return;
      switch (msg.type) {
        case 'phase':
          if (msg.phase === 'starting') changePhase('starting');
          else if (msg.phase === 'awaiting-token') changePhase('awaiting-token');
          else if (msg.phase === 'awaiting-approval') changePhase('awaiting-approval');
          else if (msg.phase === 'submitting') changePhase('submitting');
          break;
        case 'auth-url': {
          if (typeof msg.url === 'string') setAuthUrl(safeAuthUrl(msg.url));
          if (typeof msg.deviceCode === 'string') setDeviceCode(msg.deviceCode);
          const paste =
            typeof msg.tokenPaste === 'boolean'
              ? msg.tokenPaste
              : TOKEN_PASTE_PROVIDERS.has(providerName);
          setTokenPasteFlow(paste);
          changePhase(paste ? 'awaiting-token' : 'awaiting-approval');
          break;
        }
        case 'output':
          // antigravity debug terminal: write raw agy TUI output to the xterm.
          if (typeof msg.data === 'string') termRef.current?.write(msg.data);
          break;
        case 'queue':
          // The job this dialog is waiting on is queued behind the CLI slots agents share.
          // Carries its own state rather than a phase, because it can happen twice in one
          // sign-in (container create, then the post-login probe) and must not overwrite the
          // phase either of them is on.
          setQueueWait({
            running: typeof msg.running === 'number' ? msg.running : 0,
            // Absent on a pre-split api; falling back to 0 loses the breakdown but never
            // invents one, and the message below degrades to the plain count.
            agents: typeof msg.agents === 'number' ? msg.agents : 0,
            service: typeof msg.service === 'number' ? msg.service : 0,
            ahead: typeof msg.ahead === 'number' ? msg.ahead : 0,
          });
          break;
        case 'queue-cleared':
          setQueueWait(null);
          break;
        case 'status':
          if (typeof msg.message === 'string') setStatusLine(msg.message);
          break;
        case 'status-cleared':
          setStatusLine(null);
          break;
        case 'auth-success':
          changePhase('success');
          break;
        case 'saved': {
          const probeResult = (msg.result as CliProbeResult | undefined) ?? null;
          setSavedResult(probeResult);
          changePhase('saved');
          if (probeResult && onLoginComplete) {
            onLoginComplete(probeResult);
          }
          break;
        }
        case 'error':
          setStatusLine(null);
          changePhase('error');
          setError(
            loginRefusalReason(msg.code) ??
              (typeof msg.message === 'string' ? msg.message : 'Login failed'),
          );
          break;
        case 'exit':
          if (
            phaseRef.current !== 'saved' &&
            phaseRef.current !== 'success' &&
            phaseRef.current !== 'error'
          ) {
            changePhase('error');
            setError('Login process exited before sign-in completed. Retry the login.');
          }
          break;
      }
    };

    ws.onerror = () => {
      if (disposed || refusalCode !== undefined) return;
      changePhase('error');
      setError('WebSocket error');
    };

    ws.onclose = (event) => {
      clearTimeout(connectTimeout);
      if (disposed || refusalCode !== undefined) return;
      const refusal =
        event?.code === CLI_LOGIN_CLOSE_CODES.AUTH_BUSY
          ? 'Another sign-in or sign-out for this account is in progress. Try again when it finishes.'
          : event?.code === CLI_LOGIN_CLOSE_CODES.SETTINGS_CHANGED
            ? 'Login settings changed. Reload and try again.'
            : event?.code === CLI_LOGIN_CLOSE_CODES.UNSUPPORTED
              ? 'Interactive sign-in is unavailable for this provider. Configure its credentials in provider settings.'
              : null;
      if (refusal) {
        refusalCode = event.code;
        setQueueWait(null);
        setStatusLine(null);
        setError(refusal);
        changePhase('error');
        return;
      }
      if (phaseRef.current === 'success') {
        // A closed socket cannot clear the queued probe; let the safety timer resume.
        setQueueWait(null);
        return;
      }
      if (phaseRef.current === 'saved' || phaseRef.current === 'error') return;
      setQueueWait(null);
      setStatusLine(null);
      setError('Connection closed. Retry the login.');
      changePhase('error');
    };

    return () => {
      disposed = true;
      clearTimeout(connectTimeout);
      try {
        ws.close(1000, 'unmount');
      } catch {
        // ignore
      }
      wsRef.current = null;
    };
  }, [open, providerId, providerName, onLoginComplete, retryNonce, changePhase]);

  useEffect(() => {
    if (open) setUrlAttempt(1);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // antigravity is terminal-driven (agy's TUI needs a real interactive flow);
    // tearing down + reconnecting the WS every 30s restarts agy mid-init, so the
    // URL-wait auto-reconnect must not apply to it.
    if (providerName === 'antigravity') return;
    if (authUrl) return;
    if (phase !== 'awaiting-token' && phase !== 'awaiting-approval') return;
    const timer = setTimeout(() => {
      if (urlAttempt >= MAX_URL_WAIT_ATTEMPTS) {
        changePhase('error');
        setError(
          `Sign-in URL never arrived after ${MAX_URL_WAIT_ATTEMPTS} attempts. ` +
            `The CLI may be stuck waiting on stdin or printing the URL in an unrecognized format.`,
        );
        return;
      }
      setUrlAttempt((n) => n + 1);
      setRetryNonce((n) => n + 1);
    }, URL_WAIT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [open, phase, authUrl, urlAttempt, providerName, changePhase]);

  // Safety net: phase 'success' ("testing and saving credentials...") waits on the server's
  // post-login probe + 'saved' frame. If that frame never arrives (e.g. the WS
  // closed mid-probe, so the server's wsSend was dropped), the modal would hang
  // here forever. Bound it: after SUCCESS_SAVE_TIMEOUT_MS, surface an escape. The
  // probe already persisted auth_status server-side, so re-testing reflects truth.
  //
  // Suspended while the probe is QUEUED. This timer was written when the probe was capped at
  // 30s server-side; it now waits for a CLI slot that agents can hold for minutes, and a
  // deadline running through that would fail a sign-in that is merely waiting its turn — the
  // same bug this whole change removes. `queueWait` going null restarts it, so the safety net
  // still covers the part it was built for: the probe actually running.
  useEffect(() => {
    if (phase !== 'success' || queueWait !== null) return;
    const timer = setTimeout(() => {
      changePhase('error');
      setVerifyOnly(true);
      setError(
        'Sign-in finished and your credentials were saved, but the connection test did not ' +
          'come back in time. Test the connection to confirm — there is no need to sign in again.',
      );
    }, SUCCESS_SAVE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [phase, queueWait, changePhase]);

  // antigravity debug terminal: render agy's TUI in an xterm bound to the same
  // banner WS the modal owns. 'output' frames are written to the term (see
  // ws.onmessage); keystrokes/resizes are sent back as 'input'/'resize'. Other
  // providers render no terminal (termRef stays null, the 'output' case no-ops).
  useEffect(() => {
    if (!open) return;
    if (providerName !== 'antigravity' || !ANTIGRAVITY_DEBUG_TERMINAL) return;
    const mount = termMountRef.current;
    if (!mount) return;

    const term = new XTerm({
      cursorBlink: true,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      fontSize: 12,
      theme: { background: '#0a0a0a', foreground: '#e5e5e5', cursor: '#e5e5e5' },
      convertEol: true,
      scrollback: 5000,
      // Silences xterm's own "Parsing error" console.error on arbitrary TUI bytes —
      // see CliStreamViewer for why no sanitizer can cover it. App errors unaffected.
      logLevel: 'off',
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon());
    term.loadAddon(new ClipboardAddon(undefined, cliClipboard));
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      if (ev.ctrlKey && ev.shiftKey && (ev.key === 'V' || ev.key === 'v')) {
        // A plain-HTTP origin has no navigator.clipboard; the key is still consumed.
        void navigator.clipboard
          ?.readText()
          .then((t) => {
            if (t) term.paste(t);
          })
          .catch(() => {});
        return false;
      }
      return true;
    });
    term.open(mount);
    termRef.current = term;
    let disposed = false;
    let fitRaf1 = 0;
    let fitRaf2 = 0;

    const sendFrame = (frame: unknown) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
    };
    const fitAndResize = () => {
      if (disposed) return;
      try {
        fitAddon.fit();
        term.refresh(0, term.rows - 1);
      } catch {
        // ignore
      }
      const { rows, cols } = term;
      if (rows > 0 && cols > 0) sendFrame({ type: 'resize', rows, cols });
    };
    const inputDisposable = term.onData((data) => sendFrame({ type: 'input', data }));

    fitRaf1 = requestAnimationFrame(() => {
      fitRaf2 = requestAnimationFrame(() => {
        if (disposed) return;
        fitAndResize();
        term.focus();
      });
    });
    const ro = new ResizeObserver(() => fitAndResize());
    ro.observe(mount);
    window.addEventListener('resize', fitAndResize);
    const t1 = setTimeout(fitAndResize, 300);
    const t2 = setTimeout(fitAndResize, 1200);

    return () => {
      disposed = true;
      cancelAnimationFrame(fitRaf1);
      cancelAnimationFrame(fitRaf2);
      clearTimeout(t1);
      clearTimeout(t2);
      window.removeEventListener('resize', fitAndResize);
      ro.disconnect();
      inputDisposable.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [open, providerName, retryNonce, cliClipboard]);

  const handleSubmitToken = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const trimmed = token.trim();
    if (!trimmed) return;
    changePhase('submitting');
    ws.send(JSON.stringify({ type: 'token-input', token: trimmed }));
  }, [token, changePhase]);

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  /** Re-run ONLY the connection test, for a sign-in that saved its credentials and then lost
   *  its verification. Same probe the provider page's "Test connection" runs, so the result the
   *  user sees here is the one stored against the provider. */
  const retestConnection = useCallback(async () => {
    setVerifying(true);
    setError(null);
    try {
      const probeResult = await runCliProbe(providerId);
      setSavedResult(probeResult);
      setVerifyOnly(false);
      changePhase('saved');
      if (onLoginComplete) onLoginComplete(probeResult);
    } catch (err) {
      // Stay in the verify-only branch: the credentials are still saved, so the way out is
      // another test, never another login.
      changePhase('error');
      setError(err instanceof Error ? err.message : 'Connection test failed');
    } finally {
      setVerifying(false);
    }
  }, [providerId, onLoginComplete, changePhase]);

  if (!open) return null;

  const isTokenPaste = tokenPasteFlow ?? TOKEN_PASTE_PROVIDERS.has(providerName);
  // Debug-only: render agy's live TUI in an xterm. The hidden field flow works
  // without it now that the server sizes the PTY itself; flip to true to debug.
  const showTerminal = providerName === 'antigravity' && ANTIGRAVITY_DEBUG_TERMINAL;
  // amp reaches this only on an older pinned CLI, where what it reads is a code.
  const pastesCode = providerName === 'antigravity' || providerName === 'amp';
  const pasteItemLabel = pastesCode ? 'code' : 'token';
  const pasteInputPlaceholder = pastesCode ? 'Paste code here' : 'Paste token here';

  return (
    <Dialog
      open={open}
      dismissOnBackdrop={false}
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
      aria-label={`Sign in — ${providerLabel}`}
      className="w-[calc(100vw-2rem)] max-w-2xl"
      backdropClassName="bg-black/70 backdrop-blur-none"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col gap-4 overflow-y-auto rounded-lg border border-neutral-800 bg-neutral-950 p-5 shadow-xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-neutral-50">Sign in — {providerLabel}</h2>
            <p className="text-xs text-neutral-500">{providerName}</p>
          </div>
          <div className="flex items-center gap-2">
            {cliPendingChars !== null && (
              <button
                type="button"
                onClick={copyPending}
                title="The CLI asked to copy this, but the browser only allows a clipboard write from a click. Click to complete it."
                className="rounded border border-indigo-600 px-2 py-1 text-xs text-indigo-300 hover:bg-indigo-950"
              >
                {cliCopied ? 'Copied' : `Copy from CLI (${cliPendingChars})`}
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              className="rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-800"
              aria-label="Close"
            >
              Close
            </button>
          </div>
        </div>

        <FormError message={error} />

        {showTerminal && phase !== 'saved' && phase !== 'success' && (
          <div className="flex flex-col gap-1">
            <p className="text-xs text-neutral-400">
              Antigravity sign-in (live terminal). Read the URL below, finish OAuth in your browser,
              then type or paste the code here (Ctrl+Shift+V to paste) and press Enter.
            </p>
            <div
              ref={termMountRef}
              className="h-72 w-full overflow-hidden rounded border border-neutral-800 bg-[#0a0a0a] p-2"
            />
          </div>
        )}

        {/* Outranks the phase rows below: while this is up, the phase they would describe has
            not begun. Deliberately states the machine's condition and never an ETA — `running`
            falls as agents finish and `ahead` is almost always 0, so any countdown would be a
            promise this cannot keep. */}
        {queueWait !== null && (
          <BannerRow tone="info">
            <Spinner />
            <span>
              {queueWait.running === 0
                ? // Queued with nothing running means no worker is taking jobs — paused queue,
                  // or one restarting. Saying "0 jobs are using every slot" would be nonsense.
                  'Queued — waiting for a CLI worker to pick this up.'
                : `Waiting for a free CLI slot — ${describeSlotHolders(queueWait)}.`}
              {queueWait.ahead > 0
                ? ` ${queueWait.ahead} other sign-in or test is ahead of you.`
                : queueWait.running > 0
                  ? ' Your sign-in starts as soon as one finishes.'
                  : ''}{' '}
              Cancel below if you would rather not wait.
            </span>
          </BannerRow>
        )}

        {statusLine !== null && (
          <BannerRow tone="info">
            <Spinner />
            <span>{statusLine}</span>
          </BannerRow>
        )}

        {queueWait === null && (phase === 'connecting' || phase === 'starting') && (
          <BannerRow tone="info">
            <Spinner />
            <span>{phase === 'connecting' ? 'Connecting...' : 'Starting login container...'}</span>
          </BannerRow>
        )}

        {(phase === 'awaiting-token' || phase === 'submitting') && isTokenPaste && (
          <div className="rounded-md border border-indigo-500/40 bg-indigo-950/30 p-3 text-sm text-indigo-100">
            <p className="font-medium">Complete sign-in:</p>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-indigo-200/90">
              <li>
                {authUrl ? (
                  <a
                    href={authUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium underline hover:text-indigo-100"
                  >
                    Open the sign-in page
                  </a>
                ) : (
                  <span className="italic text-indigo-300">
                    Waiting for sign-in URL
                    {urlAttempt > 1 ? ` (attempt ${urlAttempt}/${MAX_URL_WAIT_ATTEMPTS})` : ''}...
                  </span>
                )}{' '}
                and finish the OAuth flow.
              </li>
              <li>Copy the {pasteItemLabel} shown on the confirmation page.</li>
              <li>Paste it below and click Submit.</li>
            </ol>
            <div className="mt-3 flex gap-2">
              <input
                type="text"
                placeholder={pasteInputPlaceholder}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSubmitToken();
                }}
                disabled={phase === 'submitting' || !authUrl}
                autoFocus
                className="flex-1 rounded border border-indigo-500/40 bg-neutral-900 px-2 py-1.5 text-sm text-neutral-100 placeholder:text-neutral-500 focus:border-indigo-400 focus:outline-none disabled:opacity-50"
              />
              <Button
                onClick={handleSubmitToken}
                disabled={!token.trim() || phase === 'submitting' || !authUrl}
              >
                {phase === 'submitting' ? 'Verifying...' : 'Submit'}
              </Button>
            </div>
          </div>
        )}

        {(phase === 'awaiting-token' || phase === 'awaiting-approval') && !isTokenPaste && (
          <div className="rounded-md border border-indigo-500/40 bg-indigo-950/30 p-3 text-sm text-indigo-100">
            {providerName === 'codex' && (
              <div className="mb-3 rounded border border-amber-500/40 bg-amber-950/30 p-2 text-xs text-amber-100">
                <p className="font-medium">Before you start:</p>
                <p className="mt-1 text-amber-200/90">
                  Codex OAuth requires &quot;Device authorization&quot; enabled on your ChatGPT
                  account. Enable it at{' '}
                  <a
                    href="https://chatgpt.com/#settings/Security"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium underline hover:text-amber-50"
                  >
                    chatgpt.com/#settings/Security
                  </a>{' '}
                  (Security → Device authorization) before approving the device code below.
                </p>
              </div>
            )}
            <p className="font-medium">Complete sign-in:</p>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-indigo-200/90">
              <li>
                {authUrl ? (
                  <a
                    href={authUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium underline hover:text-indigo-100"
                  >
                    Open the sign-in page
                  </a>
                ) : (
                  <span className="italic text-indigo-300">
                    Waiting for sign-in URL
                    {urlAttempt > 1 ? ` (attempt ${urlAttempt}/${MAX_URL_WAIT_ATTEMPTS})` : ''}...
                  </span>
                )}
              </li>
              {deviceCode && (
                <li>
                  {/* A device URL that already carries the code opens a page with the
                      code filled in and nothing but approve/deny on it — amp and grok
                      both do this — so telling the user to enter it is wrong. Keyed on
                      the code being IN the URL rather than on the provider, and the
                      fallback is "enter": being told to type a code that is already
                      there is a smaller failure than not being told to type one. */}
                  {authUrl?.includes(deviceCode)
                    ? 'Check the page shows this code:'
                    : 'Enter this device code:'}{' '}
                  <code className="rounded bg-neutral-900 px-2 py-0.5 font-mono text-base font-bold text-indigo-50">
                    {deviceCode}
                  </code>
                </li>
              )}
              <li>Approve access and return here — we&apos;ll detect it automatically.</li>
            </ol>
            <div className="mt-3 flex items-center gap-3 text-xs text-indigo-200/80">
              <Spinner />
              <span>Waiting for approval...</span>
            </div>
          </div>
        )}

        {phase === 'success' && (
          <BannerRow tone="success">
            <Checkmark />
            <span>Authentication successful — testing and saving credentials...</span>
          </BannerRow>
        )}

        {phase === 'saved' &&
          (() => {
            const authStatus = savedResult?.cli?.authStatus ?? 'unknown';
            const authMessage = savedResult?.cli?.authMessage;
            const probeVerified = authStatus === 'ok';
            return (
              <>
                {probeVerified ? (
                  <BannerRow tone="success">
                    <Checkmark />
                    <span>Signed in and verified.</span>
                  </BannerRow>
                ) : (
                  <div className="rounded-md border border-amber-500/40 bg-amber-950/30 p-3 text-sm text-amber-100">
                    <p className="font-medium">Credentials saved, but verification failed.</p>
                    <p className="mt-1 text-xs text-amber-200/90">
                      Probe status:{' '}
                      <code className="rounded bg-neutral-900 px-1 font-mono">{authStatus}</code>
                      {authMessage ? ` — ${authMessage}` : ''}
                    </p>
                    <p className="mt-1 text-xs text-amber-200/80">Try signing in again.</p>
                  </div>
                )}
                <div className="flex items-center justify-end gap-2 border-t border-neutral-800 pt-3">
                  {probeVerified ? (
                    <Button onClick={handleClose}>Done</Button>
                  ) : (
                    <>
                      <Button variant="ghost" onClick={handleClose}>
                        Close
                      </Button>
                      <Button
                        onClick={() => {
                          setUrlAttempt(1);
                          setRetryNonce((n) => n + 1);
                        }}
                      >
                        Retry
                      </Button>
                    </>
                  )}
                </div>
              </>
            );
          })()}

        {/* `success` normally has nothing to cancel — the credential is already written and the
            dialog is a second from closing. But when the verification probe is QUEUED that
            second becomes minutes, and a dialog with no way out is what makes a user force-quit
            a sign-in that actually worked. */}
        {((phase !== 'saved' && phase !== 'error' && phase !== 'success') ||
          (phase === 'success' && queueWait !== null)) && (
          <div className="flex items-center justify-end gap-2 border-t border-neutral-800 pt-3">
            <Button variant="ghost" onClick={handleClose}>
              Cancel
            </Button>
          </div>
        )}

        {phase === 'error' && (
          <div className="flex items-center justify-end gap-2 border-t border-neutral-800 pt-3">
            <Button variant="ghost" onClick={handleClose}>
              Close
            </Button>
            {/* Bumping retryNonce re-opens the login WebSocket, i.e. it runs the whole OAuth
                flow again. That is right when the sign-in itself failed and wrong when it
                succeeded and only the test timed out — there the credentials are already
                saved, so re-running the login throws away a good sign-in. */}
            {verifyOnly ? (
              <Button disabled={verifying} onClick={() => void retestConnection()}>
                {verifying ? 'Testing...' : 'Test connection'}
              </Button>
            ) : (
              <Button
                onClick={() => {
                  setUrlAttempt(1);
                  setRetryNonce((n) => n + 1);
                }}
              >
                Retry
              </Button>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function BannerRow({ tone, children }: { tone: 'info' | 'success'; children: React.ReactNode }) {
  const color =
    tone === 'success'
      ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-100'
      : 'border-indigo-500/40 bg-indigo-950/30 text-indigo-100';
  return (
    <div className={`flex items-center gap-3 rounded-md border p-3 text-sm ${color}`}>
      {children}
    </div>
  );
}

function Spinner() {
  return (
    <svg
      className="h-4 w-4 animate-spin text-current"
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

function Checkmark() {
  return (
    <svg
      className="h-4 w-4 text-current"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
    </svg>
  );
}
