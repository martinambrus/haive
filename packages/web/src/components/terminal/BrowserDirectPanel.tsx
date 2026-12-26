'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskAccessUnavailable } from '@haive/shared';
import { api, API_BASE_URL } from '@/lib/api-client';
import { useBrowserDirectAccess } from '@/lib/use-global-pause';
import { usePersistedToggle } from '@/lib/use-persisted-toggle';
import { useRuntimeProgress } from '@/lib/use-runtime-progress';

// The "test in your own browser" info box — the direct-mode counterpart to
// BrowserVncPanel. Instead of streaming the in-container browser over VNC, it shows
// the URL(s) the user opens in THEIR browser (localhost + *.ddev.site), fetched from
// /tasks/:id/access-urls. That endpoint runs the same runtime-ensure handshake the
// VNC bridge uses, so it returns once the app is serving and its port is published.

interface AccessEndpoint {
  kind:
    | 'localhost'
    | 'ddev-http'
    | 'ddev-https'
    | 'proxy-subdomain'
    | 'database'
    | 'mailpit'
    | 'mailpit-https';
  label: string;
  url: string;
  trusted?: boolean;
}
interface AccessUrlsResponse {
  enabled: boolean;
  accessUrls: AccessEndpoint[];
  pending?: boolean;
  unavailable?: TaskAccessUnavailable;
}
type State =
  'idle' | 'loading' | 'ready' | 'pending' | 'disabled' | 'error' | TaskAccessUnavailable;

interface BrowserDirectPanelProps {
  taskId: string;
  /** Header label; defaults to the direct-testing wording. */
  title?: string;
  /** When this flips true (the owning step finished), collapse so a finished step
   *  doesn't keep the box open behind later steps. The user can re-open it. */
  autoCollapse?: boolean;
  /** Stable id (e.g. the owning step id) to persist collapsed/expanded per task. */
  persistId?: string;
  /** How long the panel waits for a starting app before it gives up; tests pass a short one. */
  maxWaitMs?: number;
}

// While the runtime cold-boots the access-urls endpoint returns an empty list (202);
// retry quietly a bounded number of times before surfacing an error, like the VNC panel.
// Only quiet retries count: while a running ensure job reports progress the panel keeps
// waiting, and starts no new request once `maxWaitMs` has passed.
const MAX_RETRIES = 8;
const RETRY_DELAY_MS = 3000;
export const BROWSER_PANEL_MAX_WAIT_MS = 15 * 60_000;

export function BrowserDirectPanel({
  taskId,
  title,
  autoCollapse,
  persistId,
  maxWaitMs = BROWSER_PANEL_MAX_WAIT_MS,
}: BrowserDirectPanelProps) {
  const [expanded, setExpanded, setExpandedAuto] = usePersistedToggle(
    persistId ? `task-ui:${taskId}:direct:${persistId}` : null,
    true,
  );
  const [state, setState] = useState<State>('idle');
  const [urls, setUrls] = useState<AccessEndpoint[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const retriesRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When the current waiting episode began; null between episodes.
  const waitingSinceRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  // Only the newest load may write its answer: one asked before the access switch changed is stale.
  const loadSeqRef = useRef(0);
  const directAccess = useBrowserDirectAccess();
  const seenAccessRef = useRef(directAccess);
  // The setting the first answer came under, held once against the first value read.
  const [answeredUnder, setAnsweredUnder] = useState<boolean>();
  const reconciledRef = useRef(false);
  // Polled while collapsed too: the retries go on, and they read it.
  const progress = useRuntimeProgress(taskId, state === 'loading' || state === 'pending');
  const progressRef = useRef<string | null>(null);
  useEffect(() => {
    progressRef.current = progress;
  }, [progress]);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    waitingSinceRef.current ??= Date.now();
    setState('loading');
    setMessage(null);
    try {
      const data = await api.post<AccessUrlsResponse>(`/tasks/${taskId}/access-urls`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setAnsweredUnder((first) => first ?? data.enabled);
      if (!data.enabled) {
        waitingSinceRef.current = null;
        setState('disabled');
        return;
      }
      if (data.unavailable) {
        waitingSinceRef.current = null;
        setState(data.unavailable);
        return;
      }
      // Browser-only: a `database` endpoint can ride the same accessUrls payload (the
      // DatabaseAccessPanel renders that). Drop it here, and base ready/empty on the
      // browser subset — else a db-only payload would flip to 'ready' with an empty list.
      const browserUrls = data.accessUrls.filter((u) => u.kind !== 'database');
      if (browserUrls.length > 0) {
        setUrls(browserUrls);
        retriesRef.current = 0;
        waitingSinceRef.current = null;
        setState('ready');
        return;
      }
      // Empty list → the runtime is still coming up; retry quietly until it's ready.
      setState('pending');
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        // Decided when the timer fires, not when the answer came: a failed job's progress
        // line has cleared by then.
        const quiet = !progressRef.current;
        const waited = Date.now() - (waitingSinceRef.current ?? Date.now());
        if ((quiet && retriesRef.current >= MAX_RETRIES) || waited >= maxWaitMs) {
          waitingSinceRef.current = null;
          setMessage('The app environment is taking longer than expected to start.');
          setState('error');
          return;
        }
        retriesRef.current = quiet ? retriesRef.current + 1 : 0;
        void load();
      }, RETRY_DELAY_MS);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      waitingSinceRef.current = null;
      setMessage((err as Error).message ?? 'Failed to load the access URLs');
      setState('error');
    }
  }, [taskId, maxWaitMs]);

  useEffect(() => {
    if (expanded && state === 'idle') void load();
  }, [expanded, state, load]);

  useEffect(() => {
    // Set here as well as at creation: StrictMode runs the cleanup and then this again.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, []);

  // An administrator switched browser access while the panel was mounted, or before the first value
  // was read: what it shows was loaded under the other setting, so it starts over.
  useEffect(() => {
    if (directAccess === undefined) return;
    const switched = seenAccessRef.current !== undefined && seenAccessRef.current !== directAccess;
    seenAccessRef.current = directAccess;
    const stale =
      !reconciledRef.current && answeredUnder !== undefined && answeredUnder !== directAccess;
    if (answeredUnder !== undefined) reconciledRef.current = true;
    if (!switched && !stale) return;
    loadSeqRef.current += 1;
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retriesRef.current = 0;
    waitingSinceRef.current = null;
    setState('idle');
  }, [directAccess, answeredUnder]);

  // Collapse once the owning step finishes (false→true edge only, not on mount, so a
  // reload of an already-finished step doesn't clobber a persisted "expanded").
  // Ephemeral setter so this programmatic collapse never writes localStorage; only
  // the user's toggle persists, and a remount restores the open-by-default fallback.
  const prevAutoCollapse = useRef(autoCollapse);
  useEffect(() => {
    if (autoCollapse && !prevAutoCollapse.current) setExpandedAuto(false);
    prevAutoCollapse.current = autoCollapse;
  }, [autoCollapse, setExpandedAuto]);

  const retry = useCallback(() => {
    retriesRef.current = 0;
    waitingSinceRef.current = null;
    void load();
  }, [load]);

  const copy = useCallback((url: string) => {
    void navigator.clipboard?.writeText(url).then(
      () => {
        setCopied(url);
        setTimeout(() => setCopied((c) => (c === url ? null : c)), 1500);
      },
      () => {},
    );
  }, []);

  const caHref = `${API_BASE_URL}/tasks/${taskId}/ddev-ca`;
  const hasTrustedHttps = urls.some((u) => u.kind === 'ddev-https' && u.trusted);

  return (
    <div className="flex flex-col gap-1 rounded-md border border-neutral-800 bg-neutral-950 p-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-neutral-300">
          {title ?? 'Open the app in your browser'}
          {state === 'ready' && <span className="ml-2 text-emerald-400">● ready</span>}
          {(state === 'loading' || state === 'pending') && (
            <span className="ml-2 text-neutral-500">starting…</span>
          )}
        </span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="text-xs text-indigo-400 underline"
        >
          {expanded ? 'Hide' : 'Show'} URLs
        </button>
      </div>

      {expanded && (
        <div className="flex flex-col gap-2 px-1 py-1">
          {state === 'ready' ? (
            <>
              <p className="text-xs text-neutral-400">
                Test the running app in your own browser at any of these URLs:
              </p>
              <ul className="flex flex-col gap-1">
                {urls.map((u) => (
                  <li key={u.kind} className="flex items-center gap-2 text-sm">
                    <span className="w-28 shrink-0 text-xs text-neutral-500">{u.label}</span>
                    <a
                      href={u.url}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate font-mono text-indigo-300 underline"
                    >
                      {u.url}
                    </a>
                    <button
                      type="button"
                      onClick={() => copy(u.url)}
                      className="shrink-0 text-xs text-neutral-400 underline hover:text-neutral-200"
                    >
                      {copied === u.url ? 'copied' : 'copy'}
                    </button>
                  </li>
                ))}
              </ul>
              {hasTrustedHttps && (
                <p className="text-xs text-neutral-500">
                  For the HTTPS URL to be trusted (no certificate warning),{' '}
                  <a href={caHref} className="text-indigo-400 underline" download>
                    install the local CA
                  </a>{' '}
                  once.
                </p>
              )}
            </>
          ) : state === 'disabled' ? (
            <p className="text-sm text-amber-400">
              Direct browser access is turned off by an administrator.
            </p>
          ) : state === 'error' ? (
            <div className="flex flex-col items-start gap-1">
              <p className="text-sm text-amber-400">{message ?? 'Could not load the app URL.'}</p>
              <button type="button" onClick={retry} className="text-xs text-indigo-400 underline">
                Try again
              </button>
            </div>
          ) : state === 'not-published' ? (
            <p className="text-sm text-neutral-400">
              This task was not set up to publish an app to your machine, so there is no address to
              open in your own browser.
            </p>
          ) : state === 'no-app' ? (
            <div className="flex flex-col items-start gap-1">
              <p className="text-sm text-amber-400">
                There is no running app to open: this task has no booted app.
              </p>
              <button type="button" onClick={retry} className="text-xs text-indigo-400 underline">
                Try again
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-neutral-700 border-t-indigo-400" />
                <p className="text-sm text-neutral-300">
                  Starting the app environment… first boot can take a minute or two.
                </p>
              </div>
              {progress && <p className="text-xs text-neutral-400">{progress}</p>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
