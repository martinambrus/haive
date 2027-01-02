'use client';

import { useEffect, useRef, useState } from 'react';
import { usePlanPending, type PlanActivityReporter } from './plan-activity';
import Link from 'next/link';
import type { FormSchema } from '@haive/shared';
import {
  PLAN_MERGE_STEP_ID,
  api,
  discardPlanMerge,
  discardUnownedPlanMerge,
  submitPlanMergeTurn,
  type ApiError,
  type PlanMergeState,
  type PlanMergeFailure,
  type PlanMergeResponse,
  type Task,
  type TaskStep,
} from '@/lib/api-client';
import { Button, FormError } from '@/components/ui';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { MarkdownView } from '@/components/markdown/markdown-view';
import { planOrigin, rememberTaskOrigin } from '@/lib/task-origin';
import { isAwaitingFormInput } from '@/lib/submit-state';
import { isTaskDead } from '@/lib/step-banners';

const POLL_MS = 2000;
const DEAD_POLL_MS = 30_000;
const ENDED_MERGE_STATUSES = new Set<Task['status']>(['completed', 'cancelled', 'failed']);

type MergeNotice = { taskId: string; text: string; retry?: boolean; link?: string };

function mergeOutcome(
  taskId: string,
  task: Pick<Task, 'status'>,
  steps: TaskStep[] = [],
): MergeNotice | null {
  if (!ENDED_MERGE_STATUSES.has(task.status)) return null;
  const warning = steps.find(
    (step) => step.stepId === PLAN_MERGE_STEP_ID && step.status === 'done',
  )?.warningMessage;
  return {
    taskId,
    text:
      task.status === 'completed'
        ? 'The remote was merged into your checkout and pushed.' + (warning ? ' ' + warning : '')
        : task.status === 'cancelled'
          ? 'This merge was cancelled elsewhere. Its scratch worktree may be discarded unless another merge holds it. This does not undo changes already merged into your checkout.'
          : 'The merge failed. Save and Pull keep any unconfirmed answer. Open the task and choose Retry to resume or Cancel to discard it.',
    retry: task.status === 'failed',
  };
}

/**
 * The merge conversation, answered here rather than on the task page.
 *
 * Same transport as the plan chat: a `plan_merge` task parks on its step form after
 * every turn, and that form is how both the follow-up and the confirmation travel.
 * The task page is where such a form is normally answered, so this panel answers it
 * instead and the user never leaves the plan.
 *
 * Deliberately NOT built by extracting a shared component out of `plan-chat.tsx`:
 * that chat ends on a blank submit while this one ends on an explicit confirm, so the
 * composer differs in the part that matters. Refactoring a working conversation to
 * serve a second caller with a different ending is how both end up wrong; the pure
 * helpers are shared instead.
 */
export function PlanMergePanel({
  repositoryId,
  merge,
  failedMerge,
  scratch,
  onDiscard,
  onChanged,
  onSettled,
  reportActivity,
}: {
  repositoryId: string;
  /** Polled by the page, which already watches this to gate Save and Pull. Passed
   *  in rather than fetched again here: two pollers for one fact drift, and the
   *  first version of this panel fetched only on MOUNT, so a merge that started
   *  afterwards never appeared at all. */
  merge: PlanMergeState | null;
  /** Durable outcome polled by the page. Null clears a superseded local failure notice. */
  failedMerge?: PlanMergeFailure | null;
  scratch?: PlanMergeResponse['scratch'];
  onDiscard?: () => void;
  /** Re-read the merge (new turns in the transcript). */
  onChanged: () => void;
  /** Called when an end is polled or recovered, or a discard settles (including when
   *  nothing was discarded), so the page can refresh. */
  onSettled: () => void;
  reportActivity?: PlanActivityReporter;
}) {
  const [liveStep, setLiveStep] = useState<TaskStep | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discardFailure, setDiscardFailure] = useState<{
    scratchId: string;
    message: string;
  } | null>(null);
  const [notice, setNotice] = useState<MergeNotice | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  // Refs, not poll dependencies: the page passes both inline and the poll calls them when it
  // settles, so depending on them would re-poll a parked merge on every page render.
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  // Bumped after an answer: a settled poll has stopped and the task id is unchanged.
  const [pollRestart, setPollRestart] = useState(0);
  // Discard only queues the cancel, so the step still reads as parked until it lands.
  const [discardedTaskId, setDiscardedTaskId] = useState<string | null>(null);
  const discardRequestedRef = useRef<string | null>(null);
  const [deadTaskId, setDeadTaskId] = useState<string | null>(null);
  const [pausedTaskId, setPausedTaskId] = useState<string | null>(null);

  // Poll the task only while it is working, and stop the moment it parks or reaches
  // a terminal status — the same self-terminating shape the plan chat uses, so an
  // idle conversation costs nothing.
  const taskId = merge?.taskId ?? null;
  // Retain the last displayed merge so its outcome can be recovered after the page removes it.
  const lastTaskIdRef = useRef(taskId);
  // A poll can replace a conversation or an unowned answer while a request is pending.
  const scratchId = !merge && scratch?.reason === 'plan_merge_unowned' ? scratch.scratchId : null;
  const displayed = useRef({ taskId, scratchId });
  displayed.current = { taskId, scratchId };
  const discardRequest = useRef<symbol | null>(null);
  const isStaleReply = (replyTaskId: string): boolean =>
    displayed.current.scratchId !== null ||
    (displayed.current.taskId !== null && displayed.current.taskId !== replyTaskId);
  const discarding = taskId !== null && discardedTaskId === taskId;
  const dead = taskId !== null && deadTaskId === taskId;
  useEffect(() => {
    setDraft('');
    setError(null);
    setLiveStep(null);
    discardRequest.current = null;
    setBusy(false);
    setDiscardFailure(null);
    setDiscardedTaskId(null);
    setDeadTaskId(null);
    setPausedTaskId(null);
    // An ended outcome survives the refresh to null, but belongs to no later conversation.
    if (taskId !== null) {
      discardRequestedRef.current = null;
      lastTaskIdRef.current = taskId;
      setNotice(null);
    }
  }, [taskId]);

  // A refused Discard refreshes the page, which brings the changed answer's new id. Its message
  // says why Discard is back, so only the request ends here: `isCurrent` already drops a late reply.
  useEffect(() => {
    discardRequest.current = null;
    setBusy(false);
  }, [scratchId]);

  useEffect(() => {
    if (!taskId) {
      setLiveStep(null);
      const previousTaskId = lastTaskIdRef.current;
      if (
        !previousTaskId ||
        notice?.taskId === previousTaskId ||
        discardRequestedRef.current === previousTaskId
      )
        return;
      // The page may see the end first, or the panel may have stopped at a form.
      // Retry unreadable tasks twice; any answer ends this bounded recovery.
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let attempts = 0;
      const recover = async (): Promise<void> => {
        attempts++;
        try {
          const res = await api.get<{ task: Task; steps: TaskStep[] }>(`/tasks/${previousTaskId}`);
          if (cancelled || isTaskDead(res.task)) return;
          const outcome = mergeOutcome(previousTaskId, res.task, res.steps);
          if (outcome) {
            setNotice(outcome);
            onSettledRef.current();
          }
        } catch {
          if (!cancelled && attempts < 3) timer = setTimeout(() => void recover(), POLL_MS);
        }
      };
      void recover();
      return () => {
        cancelled = true;
        if (timer) clearTimeout(timer);
      };
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let polledDead = false;
    const poll = async (): Promise<void> => {
      try {
        const res = await api.get<{ task: Task; steps: TaskStep[] }>(`/tasks/${taskId}`);
        if (cancelled) return;
        const step = res.steps.findLast((s) => s.stepId === PLAN_MERGE_STEP_ID) ?? null;
        const taskDead = isTaskDead(res.task);
        setLiveStep(step);
        setDeadTaskId(taskDead ? taskId : null);
        setPausedTaskId(res.task.pausedAt != null ? taskId : null);
        const ended = ENDED_MERGE_STATUSES.has(res.task.status);
        const settled = !taskDead && ((!discarding && isAwaitingFormInput(step)) || ended);
        if (settled || (taskDead && !polledDead)) onChangedRef.current();
        if (settled) {
          if (ended) {
            if (discardRequestedRef.current !== taskId) {
              setNotice(mergeOutcome(taskId, res.task, res.steps));
            }
            onSettledRef.current();
          }
          return;
        }
        polledDead = taskDead;
      } catch {
        // A transient read failure retries at the same cadence.
      }
      if (!cancelled) timer = setTimeout(() => void poll(), polledDead ? DEAD_POLL_MS : POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [taskId, pollRestart, discarding]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [merge?.messages.length]);

  const parked = !discarding && !dead && isAwaitingFormInput(liveStep);
  const form = liveStep?.formSchema as FormSchema | null | undefined;
  const origin = form?.fields.find((field) => field.id === 'originAddresses');
  const decision = form?.fields.find((field) => field.id === 'decision');
  // Manual mode pauses before the agent runs. That form accepts no revision or confirmation.
  const manualPause = parked && !decision;
  const canConfirm =
    decision?.type === 'select' && decision.options.some((option) => option.value === 'confirm');
  const working = merge !== null && !parked && !dead;
  usePlanPending(reportActivity, busy || (working && pausedTaskId !== taskId));

  async function answer(decision: 'confirm' | 'revise'): Promise<void> {
    if (!merge) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await submitPlanMergeTurn(merge.taskId, {
        decision,
        ...(decision === 'revise' ? { message: draft.trim() } : {}),
      });
      if (isStaleReply(merge.taskId)) return;
      setDraft('');
      setLiveStep(null);
      setPollRestart((n) => n + 1); // resume polling: the step is running again
      onChanged();
    } catch (e) {
      if (isStaleReply(merge.taskId)) return;
      if ((e as ApiError).code === 'step_form_not_waiting') {
        setError('That merge is no longer awaiting an answer. Refreshing its status.');
        setLiveStep(null);
        setPollRestart((n) => n + 1);
      } else {
        setError((e as ApiError).message ?? 'Could not send that');
      }
    } finally {
      if (!isStaleReply(merge.taskId)) setBusy(false);
    }
  }

  async function discard(): Promise<void> {
    if (!merge) return;
    if (
      !window.confirm(
        'Discard this merge? Its scratch worktree may be removed. Changes already merged into your checkout will remain.',
      )
    )
      return;
    setBusy(true);
    setError(null);
    setNotice(null);
    discardRequestedRef.current = merge.taskId;
    try {
      const result = await discardPlanMerge(repositoryId, merge.taskId);
      if (!result.cancelled && discardRequestedRef.current === merge.taskId) {
        discardRequestedRef.current = null;
      }
      if (isStaleReply(merge.taskId)) return;
      if (result.cancelled) {
        setDiscardedTaskId(taskId);
      } else {
        setNotice({
          taskId: merge.taskId,
          text: 'The merge is no longer open: it completed, was cancelled or failed. Nothing was discarded.',
        });
      }
      onSettled();
    } catch (e) {
      if (discardRequestedRef.current === merge.taskId) discardRequestedRef.current = null;
      if (isStaleReply(merge.taskId)) return;
      setError((e as ApiError).message ?? 'Could not discard the merge');
      // The page may have removed the merge while recovery was suppressed by this request.
      // Clearing the ref alone does not re-run that effect.
      if (displayed.current.taskId === null) setPollRestart((n) => n + 1);
    } finally {
      if (!isStaleReply(merge.taskId)) setBusy(false);
    }
  }

  async function discardUnowned(): Promise<void> {
    if (!scratchId) return;
    if (
      !window.confirm(
        'Discard the saved merge and all changes in its scratch worktree? Your checkout and branch will stay as they are.',
      )
    )
      return;
    const request = Symbol();
    discardRequest.current = request;
    const isCurrent = () =>
      displayed.current.scratchId === scratchId && discardRequest.current === request;
    onDiscard?.();
    setBusy(true);
    setError(null);
    try {
      await discardUnownedPlanMerge(repositoryId, scratchId);
    } catch (e) {
      if (isCurrent()) {
        const message = (e as ApiError).message ?? 'Could not discard the saved merge.';
        if ((e as ApiError).code === 'plan_merge_discard_blocked')
          setDiscardFailure({ scratchId, message });
        else setError(message);
      }
    } finally {
      if (isCurrent()) {
        discardRequest.current = null;
        setBusy(false);
        onChanged();
      }
    }
  }

  if (!merge && scratch?.reason === 'plan_merge_shared' && !failedMerge)
    return (
      <div
        role="status"
        className="rounded-md border border-neutral-800 px-3 py-2 text-xs text-neutral-400"
      >
        <InlineMarkdown body="Another repository using this folder holds the merge. Resolve it from that repository first." />
      </div>
    );

  // With no failed task to link, an answer Haive cannot verify still needs to say why
  // Discard is missing: the worker never removes a scratch whose content it cannot bind.
  if (!merge && scratch?.reason === 'plan_merge_unverified' && !failedMerge)
    return (
      <>
        <div
          role="status"
          className="rounded-md border border-neutral-800 px-3 py-2 text-xs text-neutral-400"
        >
          <InlineMarkdown body="Haive could not verify the saved merge, so it offers no Discard. Check the scratch worktree `.haive/worktrees/plan-merge`: its registration, or a nested repository or submodule inside it. Save and Pull still work." />
        </div>
        <FormError message={error} />
      </>
    );

  // A poll can return the same locked registration. Keep the worker's
  // recovery advice until the answer changes or the person reloads.
  if (
    !merge &&
    scratch?.reason === 'plan_merge_unowned' &&
    discardFailure?.scratchId === scratch.scratchId
  )
    return <FormError message={discardFailure.message} />;

  if (!merge && scratch?.reason === 'plan_merge_unowned')
    return (
      <>
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-md border border-neutral-800 px-3 py-2 text-xs text-neutral-400"
        >
          <InlineMarkdown body="Haive could not match the saved merge to a task. Discard removes the saved answer and its scratch worktree. Your checkout and branch stay as they are." />
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void discardUnowned()}>
            Discard
          </Button>
        </div>
        <FormError message={error} />
      </>
    );

  // The cancel job may still be removing the scratch after our own Discard.
  if (
    !merge &&
    scratch?.reason === 'plan_merge_cancelled' &&
    !scratch.finished &&
    scratch.taskId === discardRequestedRef.current
  )
    return null;

  // A cancellation can leave an older failure visible while its own answer
  // still blocks Retry. Only the scratch holder can explain that refusal.
  let shownNotice = notice;
  if (!merge) {
    if (scratch?.reason === 'plan_merge_shared' && failedMerge) {
      // The hold carries no sibling id. Only this repository's failed
      // conversation can be cancelled from here.
      shownNotice = {
        taskId: failedMerge.taskId,
        text: 'Another repository using this folder may hold the merge. You can still cancel this repository’s failed merge.',
        link: 'Open the failed task',
      };
    } else if (scratch?.reason === 'plan_merge_cancelled') {
      shownNotice = {
        taskId: scratch.taskId,
        text: scratch.finished
          ? 'The cancelled merge still has a saved answer. To retry cleanup, choose Resolve with an agent. If it is missing, choose Pull first to check for conflicts.'
          : 'Cleanup for the cancelled merge is pending. Wait for it to finish before retrying.',
        link: 'Open the cancelled task',
      };
    } else if (scratch?.reason === 'plan_merge_failed') {
      shownNotice = mergeOutcome(scratch.taskId, { status: 'failed' });
    } else if (scratch?.reason === 'plan_merge_open') {
      shownNotice = {
        taskId: scratch.taskId,
        text: 'Another merge is open.',
        link: 'Open the merge task',
      };
    } else if (scratch?.reason === 'plan_merge_unverified' && failedMerge) {
      shownNotice = {
        taskId: failedMerge.taskId,
        text: 'Haive could not verify the saved merge. Check the worktree registration before retrying.',
      };
    } else if (failedMerge !== undefined) {
      shownNotice = failedMerge
        ? mergeOutcome(failedMerge.taskId, failedMerge)
        : notice?.retry
          ? null
          : notice;
    }
  }
  const outcome =
    shownNotice && (merge === null || merge.taskId === shownNotice.taskId) ? (
      <div
        role="status"
        className="rounded-md border border-neutral-800 px-3 py-2 text-xs text-neutral-400"
      >
        <InlineMarkdown body={shownNotice.text} />
        {(shownNotice.retry || shownNotice.link) && (
          <Link
            href={`/tasks/${shownNotice.taskId}`}
            onClick={() =>
              rememberTaskOrigin(`/tasks/${shownNotice.taskId}`, planOrigin(repositoryId))
            }
            className="text-indigo-300 underline"
          >
            {shownNotice.link ?? 'Open the task to retry'}
          </Link>
        )}
      </div>
    ) : null;
  if (!merge)
    return (
      <>
        {outcome}
        <FormError message={error} />
      </>
    );

  return (
    <>
      {outcome}
      <div className="flex flex-col gap-2 rounded-md border border-amber-900 bg-amber-950/20 p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-semibold text-amber-200">
            Resolving the merge with the remote
          </p>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || discarding}
            onClick={() => void discard()}
          >
            Discard
          </Button>
        </div>

        {merge.messages.length > 0 && (
          <div
            style={{ height: '16rem' }}
            className="min-h-24 resize-y overflow-y-auto rounded border border-neutral-800 bg-neutral-950 p-2"
          >
            {merge.messages.map((m) => (
              <div key={m.id} className="mb-2">
                <p className="text-[11px] uppercase tracking-wide text-indigo-300">
                  {m.role === 'user' ? 'You' : 'Agent'}
                </p>
                <MarkdownView body={m.body} className="max-h-none overflow-visible px-0 py-1" />
              </div>
            ))}
            <div ref={endRef} />
          </div>
        )}

        {working && (
          <div className="flex items-center gap-2 rounded-md border border-indigo-900/50 bg-indigo-950/30 px-3 py-2 text-xs text-indigo-300">
            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-indigo-400" />
            {liveStep?.statusMessage ?? 'Resolving…'}
          </div>
        )}

        {parked && decision && (
          <>
            {canConfirm && origin?.type === 'note' && <MarkdownView body={origin.body} />}
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={2}
              disabled={busy}
              placeholder={
                canConfirm
                  ? 'Optional — say what to do differently, then press Change something'
                  : 'Give the agent new instructions to try again'
              }
              className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 disabled:opacity-50"
            />
            <div className="flex gap-2">
              {canConfirm && (
                <Button size="sm" disabled={busy} onClick={() => void answer('confirm')}>
                  {busy ? 'Working…' : 'Confirm — merge in and push'}
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || !draft.trim()}
                onClick={() => void answer('revise')}
              >
                Change something
              </Button>
            </div>
          </>
        )}

        <FormError message={error} />
        <p className="text-[11px] text-neutral-500">
          {manualPause
            ? 'The agent is waiting for you to continue.'
            : parked && !canConfirm
              ? 'The merge still needs work. Give the agent new instructions or discard the merge.'
              : 'Confirm merges the prepared result into your checkout and pushes it. If your branch advanced, Confirm adds a merge with the new checkout commits and pushes them too.'}{' '}
          <Link
            href={`/tasks/${merge.taskId}`}
            onClick={() => rememberTaskOrigin(`/tasks/${merge.taskId}`, planOrigin(repositoryId))}
            className="text-indigo-300 underline"
          >
            {manualPause ? 'Continue on the task page' : 'Open the task to watch the agent work'}
          </Link>
          .
        </p>
      </div>
    </>
  );
}
