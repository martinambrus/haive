'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { TaskClaimView, TaskClaimParkView } from '@haive/shared/task-claim-paths';
import { api } from '@/lib/api-client';
import { ClaimHistory } from './claim-history';
import { Dialog } from '@/components/dialog';
import { claimParkBanner } from '@/lib/step-banners';
import { MarkdownView } from '@/components/markdown/markdown-view';

/** The Activity row for a file both tasks changed. The payload is untrusted. */
export function ClaimNewOverlapNote({ payload }: { payload: unknown }) {
  const other = (payload as { otherTask?: { id?: unknown; title?: unknown } | null } | null)
    ?.otherTask;
  const named = typeof other?.id === 'string' && typeof other.title === 'string';
  return (
    <div className="space-y-1">
      {named && (
        <p className="text-sm text-neutral-300">
          Other task:{' '}
          <Link
            href={`/tasks/${encodeURIComponent(other.id as string)}`}
            className="text-sky-400 underline break-words"
          >
            {other.title as string}
          </Link>
        </p>
      )}
      <MarkdownView
        body={`Both this task and ${named ? 'the other task' : 'another task'} changed these files. Whichever lands second may have to resolve a conflict.`}
      />
    </div>
  );
}

export function TaskClaims(props: Parameters<typeof CurrentClaims>[0]) {
  return (
    <>
      <CurrentClaims {...props} />
      <ClaimHistory key={props.taskId} taskId={props.taskId} waitId={props.liveStep?.claimWaitId} />
    </>
  );
}

/** Owner snapshot and exact-park Proceed action. Failed reads leave the task usable. */
function CurrentClaims({
  taskId,
  onProceed,
  liveStep,
  active = true,
  paused = false,
}: {
  taskId: string;
  onProceed?: () => void | Promise<void>;
  liveStep?: {
    id: string;
    claimWaitId?: string | null;
    claimParkState?: string | null;
    waitingStartedAt: string | null;
    statusMessage?: string | null;
  } | null;
  active?: boolean;
  paused?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<{
    taskId: string;
    fetchedAt: Date;
    stale: boolean;
    claims: TaskClaimView[];
    park: TaskClaimParkView | null;
  } | null>(null);
  const [dialogParkId, setDialogParkId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const dialogVersion = useRef(0);
  useEffect(() => {
    let mounted = true;
    let busy = false;
    const load = () => {
      if (busy) return;
      busy = true;
      api
        .get<{ claims: TaskClaimView[]; park?: TaskClaimParkView | null }>(
          `/tasks/${encodeURIComponent(taskId)}/claims`,
        )
        .then((data) => {
          if (mounted)
            setSnapshot({
              taskId,
              fetchedAt: new Date(),
              stale: false,
              claims: Array.isArray(data.claims) ? data.claims : [],
              park: data.park ?? null,
            });
        })
        .catch(() => {
          // Retain the last snapshot until a successful refetch replaces it.
          if (mounted)
            setSnapshot((previous) =>
              previous?.taskId === taskId && !previous.stale
                ? { ...previous, stale: true }
                : previous,
            );
        })
        .finally(() => {
          busy = false;
        });
    };
    load();
    const timer = setInterval(load, 30_000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [taskId, revision, liveStep?.claimWaitId, liveStep?.claimParkState]);
  const current = snapshot?.taskId === taskId ? snapshot : null;
  const claims = current?.claims ?? [];
  const candidate = current?.park;
  const park =
    active &&
    candidate &&
    (liveStep === undefined ||
      (liveStep?.id === candidate.taskStepId &&
        liveStep.claimWaitId === candidate.id &&
        (liveStep.claimParkState === undefined || liveStep.claimParkState === candidate.state) &&
        liveStep.waitingStartedAt != null &&
        new Date(liveStep.waitingStartedAt).getTime() ===
          new Date(candidate.waitStartedAt).getTime()))
      ? candidate
      : null;
  const banner = claimParkBanner(park, { paused, statusMessage: liveStep?.statusMessage });
  const proceed = async () => {
    if (!dialogParkId || submitting) return;
    const version = dialogVersion.current;
    setSubmitting(true);
    setError(null);
    try {
      await api.post(`/tasks/${encodeURIComponent(taskId)}/claims/proceed`, {
        parkId: dialogParkId,
      });
      setDialogParkId(null);
      setRevision((n) => n + 1);
      void onProceed?.();
    } catch (cause) {
      if (version !== dialogVersion.current) return;
      const { code, status } = cause as { code?: string; status?: number };
      setError(
        code === 'claim_park_resuming'
          ? 'This park is already resuming after a release. Refresh the task.'
          : code === 'claim_park_recovering'
            ? 'This park is still returning files after a base update. Try again once it finishes.'
            : code === 'claim_park_stale'
              ? 'This park is no longer current. Refresh the task before proceeding.'
              : status === 401
                ? 'Your session has expired. Sign in again before proceeding.'
                : status === 404
                  ? 'This task is no longer available. Return to the task list.'
                  : status === 403
                    ? 'You do not have permission to proceed with this task.'
                    : status === 503 || status === 429
                      ? 'Proceed is temporarily unavailable. Try again shortly.'
                      : status === 409
                        ? 'The task changed or is busy. Refresh the task and try again.'
                        : status == null
                          ? 'The connection failed. Check your connection and try again.'
                          : 'The server could not complete Proceed. Refresh the task and try again.',
      );
      setRevision((n) => n + 1);
    } finally {
      setSubmitting(false);
    }
  };
  const closeDialog = () => {
    dialogVersion.current += 1;
    setDialogParkId(null);
    setError(null);
  };
  if (!claims.length && !banner && !dialogParkId && !error) return null;
  return (
    <>
      {banner && park && (
        <section
          className="min-w-0 rounded-lg border border-amber-700 p-4 text-neutral-300"
          aria-label="Waiting for overlapping work"
        >
          <MarkdownView body={banner.text} />
          <ul className="mt-3 space-y-3">
            {park.holders.map((holder, index) => (
              <li key={holder.task?.id ?? index}>
                {holder.task && (
                  <Link
                    href={`/tasks/${encodeURIComponent(holder.task.id)}`}
                    className="text-sky-400 underline"
                  >
                    {holder.task.title}
                  </Link>
                )}
                <ClaimList
                  label="Overlapping files"
                  values={holder.overlappingFiles}
                  truncated={holder.overlappingFilesTruncated}
                  overlap
                />
                <ClaimList label="Components" values={holder.components} />
                {holder.task?.notRunning && (
                  <MarkdownView body="This holder is not running. Its claim still holds." />
                )}
                {park.proceedAvailable && holder.waitingOnPerson && (
                  <MarkdownView body="This holder is waiting on a person." />
                )}
              </li>
            ))}
          </ul>
          {park.proceedAvailable && (
            <button
              type="button"
              data-primary={String(banner.primary)}
              className={
                banner.primary
                  ? 'mt-3 rounded bg-sky-600 px-3 py-2 text-sm font-medium text-white'
                  : 'mt-3 rounded border border-neutral-500 px-3 py-2 text-sm text-neutral-300'
              }
              onClick={() => {
                setError(null);
                setDialogParkId(park.id);
              }}
            >
              Proceed anyway
            </button>
          )}
        </section>
      )}
      {error && !dialogParkId && (
        <div role="alert" className="text-sm text-red-400">
          {error}
        </div>
      )}
      {dialogParkId && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) closeDialog();
          }}
          aria-label="Proceed anyway"
        >
          <h2 className="text-lg font-semibold">Proceed anyway</h2>
          <MarkdownView body="The deferred work runs now without waiting for the other task’s changes. Your task may need to resolve conflicts later." />
          {error && (
            <div role="alert" className="text-sm text-red-400">
              {error}
            </div>
          )}
          <div className="mt-4 flex justify-end gap-3">
            <button type="button" className="text-neutral-300" onClick={closeDialog}>
              Cancel
            </button>
            <button
              type="button"
              className="rounded bg-sky-600 px-3 py-2 text-white disabled:opacity-50"
              disabled={submitting}
              onClick={() => void proceed()}
            >
              {submitting ? 'Proceeding…' : 'Proceed anyway'}
            </button>
          </div>
        </Dialog>
      )}
      {claims.length > 0 && (
        <section
          className="min-w-0 rounded-lg border border-neutral-700 p-4"
          aria-label="Other in-flight work"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Other in-flight work</h2>
            <button
              type="button"
              className="text-xs underline"
              onClick={() => setRevision((n) => n + 1)}
            >
              Refresh
            </button>
          </div>
          {current?.stale && (
            <div role="status" className="mt-2 text-amber-300">
              <MarkdownView
                body={`Could not refresh. Showing data from ${current.fetchedAt.toLocaleString()}.`}
              />
            </div>
          )}
          <MarkdownView body="File overlaps describe other in-flight work. Shared components provide context." />
          <ul className="mt-3 space-y-3">
            {claims.map((claim, index) => (
              <li
                key={claim.task?.id ?? index}
                className="min-w-0 border-t border-neutral-800 pt-3"
              >
                {claim.task && (
                  <Link
                    href={`/tasks/${encodeURIComponent(claim.task.id)}`}
                    className="text-sky-400 underline"
                  >
                    <span className="break-words">{claim.task.title}</span>
                  </Link>
                )}
                <div className="text-xs text-neutral-400">
                  {claim.priority === 'earlier'
                    ? 'Claimed earlier'
                    : claim.priority === 'later'
                      ? 'Claimed later'
                      : 'Your task has no active claim'}
                </div>
                <ClaimList
                  label="Expected files"
                  values={claim.expectedFiles}
                  truncated={claim.expectedFilesTruncated}
                />
                <ClaimList
                  label="Actual files (cached)"
                  values={claim.actualFiles}
                  truncated={claim.actualFilesTruncated}
                />
                <ClaimList label="Components" values={claim.components} />
                <ClaimList
                  label="Overlapping files"
                  values={claim.overlappingFiles}
                  truncated={claim.overlapIncomplete}
                  overlap
                />
                <ClaimList label="Shared components" values={claim.sharedComponents} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
function ClaimList({
  label,
  values,
  truncated,
  overlap,
}: {
  label: string;
  values: string[];
  truncated?: boolean;
  /** An overlap list: a truncated input also leaves the overlap check itself incomplete. */
  overlap?: boolean;
}) {
  if (!values.length && !truncated) return null;
  return (
    <div className="mt-2 text-sm">
      <div className="font-medium">{label}</div>
      <ul>
        {values.map((value, i) => (
          <li key={i} className="break-all font-mono text-xs">
            {value}
          </li>
        ))}
      </ul>
      {truncated && (
        <MarkdownView
          body={
            overlap
              ? 'Additional paths omitted; these paths and more may overlap. This list and its overlap check are incomplete.'
              : 'Additional paths omitted; this list includes these paths and more.'
          }
        />
      )}
    </div>
  );
}
