'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskAccessUnavailable } from '@haive/shared';
import { api } from './api-client';
import { useRuntimeProgress } from './use-runtime-progress';

interface AccessResponse<E> {
  enabled: boolean;
  accessUrls: E[];
  pending?: boolean;
  unavailable?: TaskAccessUnavailable;
  /** Why the boot failed, with `boot-failed`. */
  reason?: string;
}
type State =
  'idle' | 'loading' | 'ready' | 'pending' | 'disabled' | 'error' | TaskAccessUnavailable;

// While the runtime cold-boots the access endpoints return an empty list (202);
// retry quietly a bounded number of times before surfacing an error, like the VNC panel.
// Only quiet retries count: while a running ensure job reports progress the panel keeps
// waiting, and starts no new request once `maxWaitMs` has passed.
const MAX_RETRIES = 8;
const RETRY_DELAY_MS = 3000;
export const TASK_ACCESS_MAX_WAIT_MS = 15 * 60_000;

/** The wait for one of the task's access endpoints, shared by the panels that show them. */
export function useTaskAccess<E, V>({
  taskId,
  route,
  expanded,
  select,
  slowMessage,
  failMessage,
  maxWaitMs = TASK_ACCESS_MAX_WAIT_MS,
}: {
  taskId: string;
  route: 'access-urls' | 'db-access';
  /** A collapsed panel does not start loading. */
  expanded: boolean;
  /** What the panel shows out of the answer, null while there is nothing. Module-level, so
   *  that `load` keeps its identity. */
  select: (endpoints: E[]) => V | null;
  slowMessage: string;
  failMessage: string;
  /** How long to wait for a starting app before giving up; tests pass a short one. */
  maxWaitMs?: number;
}) {
  const [state, setState] = useState<State>('idle');
  const [value, setValue] = useState<V | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // The switch value the first answer came under, for a panel that also reads the switch.
  const [answeredUnder, setAnsweredUnder] = useState<boolean>();
  const retriesRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When the current waiting episode began; null between episodes.
  const waitingSinceRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  // Only the newest load may write its answer: one asked before a restart is stale.
  const loadSeqRef = useRef(0);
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
      const data = await api.post<AccessResponse<E>>(`/tasks/${taskId}/${route}`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setAnsweredUnder((first) => first ?? data.enabled);
      if (!data.enabled) {
        waitingSinceRef.current = null;
        setState('disabled');
        return;
      }
      if (data.unavailable) {
        waitingSinceRef.current = null;
        setMessage(data.reason ?? null);
        setState(data.unavailable);
        return;
      }
      const selected = select(data.accessUrls);
      if (selected !== null) {
        setValue(selected);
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
          setMessage(slowMessage);
          setState('error');
          return;
        }
        retriesRef.current = quiet ? retriesRef.current + 1 : 0;
        void load();
      }, RETRY_DELAY_MS);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      waitingSinceRef.current = null;
      setMessage((err as Error).message ?? failMessage);
      setState('error');
    }
  }, [taskId, route, select, slowMessage, failMessage, maxWaitMs]);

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

  const retry = useCallback(() => {
    retriesRef.current = 0;
    waitingSinceRef.current = null;
    void load();
  }, [load]);

  /** Drop what is loaded or on its way and start over. */
  const restart = useCallback(() => {
    loadSeqRef.current += 1;
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retriesRef.current = 0;
    waitingSinceRef.current = null;
    setState('idle');
  }, []);

  return { state, value, message, progress, answeredUnder, retry, restart };
}
