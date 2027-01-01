'use client';

import { useEffect, useState } from 'react';
import { GitMerge } from 'lucide-react';
import { api, type TaskEvent } from '@/lib/api-client';
import {
  CANCEL_FINISHED,
  cancelCleanupBanner,
  latestCancelFinish,
  leftMergeBanners,
  leftCommittedMergeBanner,
} from '@/lib/step-banners';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/dialog';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { Button, FormError } from '@/components/ui';
import { useViewerId } from '@/lib/use-viewer-id';

const POLL_MS = 3000;
const EVENT_READ_TIMEOUT_MS = 10_000;
export const CANCEL_POLL_LIMIT_MS = 5 * 60_000;

const ABORT_CONFIRM =
  'The half-finished merge is undone and the checkout goes back to how it was before the merge started. Changes the fixer made outside the conflicting files are moved aside first where Haive still has a record of them. This cannot be undone.';

interface TaskLeftMergeBannerProps {
  taskId: string;
  taskStatus: string;
  ownerId: string;
  pollLimitMs?: number;
  readTimeoutMs?: number;
}

/** A cancelled task can leave a merge open in a directory it merged in. Shows each one, and lets the
 *  person abort it behind a confirm. Which banners exist is decided by `leftMergeBanners`. */
export function TaskLeftMergeBanner(props: TaskLeftMergeBannerProps) {
  if (props.taskStatus !== 'cancelled') return null;
  // A different task must never inherit this task's deadline or outstanding requests.
  return <CancelledTaskMerges key={props.taskId} {...props} />;
}

function CancelledTaskMerges({
  taskId,
  taskStatus,
  ownerId,
  pollLimitMs = CANCEL_POLL_LIMIT_MS,
  readTimeoutMs = EVENT_READ_TIMEOUT_MS,
}: TaskLeftMergeBannerProps) {
  const [lastRead, setLastRead] = useState<TaskEvent[] | null>(null);
  const events = lastRead ?? [];
  const [pollExpired, setPollExpired] = useState(false);
  const [requestNumber, setRequestNumber] = useState(0);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [requested, setRequested] = useState<ReadonlyMap<string, number>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undoConfirming, setUndoConfirming] = useState(false);
  const [undoRequested, setUndoRequested] = useState<{ sha: string; refusals: number } | null>(
    null,
  );
  const viewerId = useViewerId(true);

  const banners = leftMergeBanners(events, { taskStatus });
  const committed = leftCommittedMergeBanner(events, { taskStatus, isOwner: viewerId === ownerId });
  const undoInFlight =
    committed?.canUndo &&
    undoRequested?.sha === committed.baseShaAfter &&
    undoRequested.refusals === committed.refusals;
  const inFlight = (key: string) => {
    const b = banners.find((x) => x.key === key && x.canAbort);
    return b !== undefined && requested.get(key) === b.refusals;
  };
  // The cancel records its reports before `task.cancel_finished`, so polling may stop once that is
  // in and no abort, Undo or projection recovery is waiting on its outcome.
  const polling = Boolean(
    !latestCancelFinish(events) ||
    banners.some((b) => inFlight(b.key)) ||
    undoInFlight ||
    committed?.resyncOwed,
  );
  const cleanup = cancelCleanupBanner(events, {
    taskStatus,
    pollExpired: polling && pollExpired,
    hasReadEvents: lastRead !== null,
  });

  // Retry can start another wait even while the same re-sync is still owed.
  function restartPolling() {
    setPollExpired(false);
    setRequestNumber((n) => n + 1);
  }

  useEffect(() => {
    if (!polling) return;
    let active: AbortController | undefined;
    let readTimer: ReturnType<typeof setTimeout>;
    const abortRead = () => {
      clearTimeout(readTimer);
      active?.abort();
      // The client may never settle, even after abort. Let the next tick try again.
      active = undefined;
    };
    const load = async () => {
      if (active) return;
      const controller = new AbortController();
      active = controller;
      readTimer = setTimeout(abortRead, readTimeoutMs);
      try {
        const data = await api.get<{ events: TaskEvent[] }>(
          `/tasks/${taskId}/events?type=merge.left_committed,merge.left_committed_settled,merge.left_committed_resynced,merge.left_open,merge.left_open_settled,${CANCEL_FINISHED}`,
          controller.signal,
        );
        if (!controller.signal.aborted) setLastRead(data.events);
      } catch {
        // The next poll tries again within the same deadline.
      } finally {
        if (active === controller) {
          clearTimeout(readTimer);
          active = undefined;
        }
      }
    };
    const stop = () => {
      clearInterval(timer);
      abortRead();
    };
    const deadline = setTimeout(() => {
      stop();
      setPollExpired(true);
    }, pollLimitMs);
    const timer = setInterval(load, POLL_MS);
    void load();
    return () => {
      clearTimeout(deadline);
      stop();
    };
  }, [taskId, polling, pollLimitMs, readTimeoutMs, requestNumber]);

  if (banners.length === 0 && !committed && !cleanup) return null;

  async function abort(key: string): Promise<void> {
    const target = banners.find((b) => b.key === key);
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/tasks/${taskId}/merges/abort`, {
        dir: target.dir,
        mergeHead: target.mergeHead,
      });
      setRequested((prev) => new Map(prev).set(key, target.refusals));
      restartPolling();
      setConfirming(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function undo(): Promise<void> {
    if (!committed?.canUndo) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/tasks/${taskId}/merges/undo`, {
        dir: committed.dir,
        baseShaAfter: committed.baseShaAfter,
      });
      setUndoRequested({ sha: committed.baseShaAfter, refusals: committed.refusals });
      restartPolling();
      setUndoConfirming(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function resync(): Promise<void> {
    if (!committed?.canResync) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`/tasks/${taskId}/merges/resync`, {
        dir: committed.dir,
        baseShaAfter: committed.baseShaAfter,
      });
      // Keep Retry available after the request: a job that exhausts its attempts still
      // owes recovery. Polling the completion event, not request copy, clears the banner.
      restartPolling();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {cleanup && (
        <div
          role="status"
          className="rounded-md border border-amber-900 bg-amber-950/40 px-4 py-3 text-amber-300"
        >
          <InlineMarkdown className="text-sm" body={cleanup.text} />
        </div>
      )}
      {committed && (
        <div
          role="status"
          className="flex items-start gap-3 rounded-md border border-amber-900 bg-amber-950/40 px-4 py-3 text-amber-300"
        >
          <GitMerge className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <InlineMarkdown className="text-sm [overflow-wrap:anywhere]" body={committed.text} />
            {committed.canResync && (
              <div>
                <Button size="sm" disabled={busy} onClick={() => void resync()}>
                  {busy ? 'Retrying…' : 'Retry'}
                </Button>
              </div>
            )}
            {committed.resyncOwed && error && <FormError message={error} />}
            {committed.canUndo &&
              (undoInFlight ? (
                <span className="text-xs opacity-80">Undoing…</span>
              ) : (
                <div>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => {
                      setError(null);
                      setUndoConfirming(true);
                    }}
                  >
                    Undo merge
                  </Button>
                </div>
              ))}
          </div>
        </div>
      )}
      {banners.map((b) => (
        <div
          key={b.key}
          role="status"
          className="flex items-start gap-3 rounded-md border border-amber-900 bg-amber-950/40 px-4 py-3 text-amber-300"
        >
          <GitMerge className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <InlineMarkdown className="text-sm [overflow-wrap:anywhere]" body={b.text} />
            {b.canAbort &&
              (inFlight(b.key) ? (
                <span className="text-xs opacity-80">Aborting…</span>
              ) : (
                <div>
                  <Button size="sm" variant="destructive" onClick={() => setConfirming(b.key)}>
                    Abort merge
                  </Button>
                </div>
              ))}
          </div>
        </div>
      ))}
      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => !open && !busy && setConfirming(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Abort this merge?</DialogTitle>
            <InlineMarkdown className="text-sm text-neutral-400" body={ABORT_CONFIRM} />
          </DialogHeader>
          {confirming && (
            <InlineMarkdown
              className="text-xs text-neutral-400"
              body={banners.find((b) => b.key === confirming)?.text ?? ''}
            />
          )}
          {error && <FormError message={error} />}
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setConfirming(null)} disabled={busy}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => confirming && void abort(confirming)}
              disabled={busy}
            >
              {busy ? 'Aborting…' : 'Abort merge'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog
        open={undoConfirming}
        aria-label="Undo merge"
        onOpenChange={(open) => !busy && setUndoConfirming(open)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Undo this merge?</DialogTitle>
            <InlineMarkdown className="text-sm text-neutral-400" body={committed?.confirm ?? ''} />
          </DialogHeader>
          {error && <FormError message={error} />}
          <div className="mt-4 flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setUndoConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy || !committed?.canUndo}
              onClick={() => void undo()}
            >
              {busy ? 'Undoing…' : 'Undo merge'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
