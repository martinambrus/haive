'use client';
import { TaskActionNotice } from '@/components/task-action-notice';
import { sandboxKillNotice, type TaskActionNotice as ActionNotice } from '@/lib/task-state';
import { PLAN_CHAT_MESSAGE_MAX_CHARS, PLAN_CHAT_MESSAGE_LIMIT_TEXT } from '@haive/shared/schemas';
import type { FormSchema } from '@haive/shared';
import { LinkButton } from '@/components/ui';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePlanAnswer, usePlanPending, type PlanActivityReporter } from './plan-activity';
import Link from 'next/link';
import { ChevronDown, ChevronRight, GitBranch, Info } from 'lucide-react';
import {
  api,
  endPlanChat,
  getPlanBuildClis,
  getPlanMessages,
  markPlanNodeRead,
  setPlanChatProvider,
  startPlanChat,
  submitPlanChatTurn,
  PLAN_CHAT_STEP_ID,
  type ApiError,
  type CliProvider,
  type CliProvidersResponse,
  type PlanConversation,
  type PlanMessage,
  type TaskStep,
  type Task,
} from '@/lib/api-client';
import { stepCliProviderIds } from '@/lib/step-cli-providers';
import { Button, FormError } from '@/components/ui';
import { MarkdownView } from '@/components/markdown/markdown-view';
import { planOrigin, rememberTaskOrigin } from '@/lib/task-origin';
import { isAwaitingFormInput } from '@/lib/submit-state';
import { isTaskDead } from '@/lib/step-banners';
import { groupPlanConversations, liveConversation, type PlanChatGroup } from './plan-chat-groups';
import {
  changeBadge,
  firstUnreadMessageId,
  startedLabel,
  stamp,
  taskProposal,
} from './plan-chat-turn';

/**
 * The per-node conversation, driven entirely from this panel.
 *
 * A plan_chat task parks on a step form after every turn, and that form is the
 * transport: the follow-up message and the "no more turns" signal both go
 * through it. The task page is where that form is normally answered, so this
 * panel answers it instead — nobody should have to leave the plan to reply to a
 * conversation about the plan.
 *
 * The step records the follow-up turn itself, so a continuing message is ONLY
 * submitted to the step. Posting to the chat endpoint as well would write the
 * turn twice and start a second conversation.
 *
 * The transcript lives in `plan_node_messages`, not in the step row, because the
 * revise loop resets that row on every cycle and would take the history with it.
 */

/** How often the live task is re-read while it is working. Matches the task
 *  page's own cadence; polling stops the moment the step parks or the task
 *  ends, so a settled conversation costs nothing. */
const POLL_MS = 2000;

/** How often a dead task is re-read, only to notice the worker reviving it. */
const DEAD_POLL_MS = 30_000;

/** How many past conversations the history section shows before asking. A node
 *  chatted about for weeks would otherwise open as a wall of folded boxes. */
const HISTORY_PREVIEW = 3;

// Notify the currently mounted chat when an older instance settles its send.
const draftListeners = new WeakMap<Map<string, string>, Set<() => void>>();

/** How a conversation that can no longer take a turn ENDED. A plain completion
 *  needs no word — the date says everything — but a cancelled or failed one is
 *  a different fact about the same transcript and has to say so. */
const OUTCOME_NOTE: Record<string, string> = {
  cancelled: 'cancelled',
  failed: 'failed',
};

export function PlanChat({
  repositoryId,
  nodeId,
  onPatched,
  onRead,
  unreadCount = 0,
  drafts: savedDrafts,
  reportActivity,
  onAnswer,
}: {
  repositoryId: string;
  nodeId: string;
  /** Called after a turn lands so the canvas can refetch — a chat rooted here
   *  is allowed to patch anywhere in the plan. */
  onPatched: () => void;
  /** Called once this node's transcript has been marked read, so the badges
   *  elsewhere can clear. */
  onRead?: () => void;
  /** Unread replies on this node at the moment it was opened — where the
   *  "new" divider goes. */
  unreadCount?: number;
  /** Page-owned drafts survive the detail panel's loading, tab and selection unmounts.
   *  Keys include the repository as well as the node. */
  drafts?: Map<string, string>;
  reportActivity?: PlanActivityReporter;
  onAnswer?: () => void;
}) {
  const [messages, setMessages] = useState<PlanMessage[]>([]);
  const [conversations, setConversations] = useState<PlanConversation[]>([]);
  const localDrafts = useRef(new Map<string, string>());
  const drafts = savedDrafts ?? localDrafts.current;
  const draftKey = `${repositoryId}:${nodeId}`;
  const draft = drafts.get(draftKey) ?? '';
  const [, setDraftRevision] = useState(0);
  function setDraft(text: string): void {
    if (text) drafts.set(draftKey, text);
    else drafts.delete(draftKey);
    draftListeners.get(drafts)?.forEach((redraw) => redraw());
  }
  useEffect(() => {
    let listeners = draftListeners.get(drafts);
    if (!listeners) {
      listeners = new Set();
      draftListeners.set(drafts, listeners);
    }
    const redraw = () => setDraftRevision((n) => n + 1);
    listeners.add(redraw);
    return () => {
      listeners.delete(redraw);
    };
  }, [drafts]);
  const [sending, setSending] = useState(false);
  const [providerNotice, setProviderNotice] = useState<ActionNotice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<CliProvider[]>([]);
  // Read by the poll below, which is not re-created when the list loads.
  const providersRef = useRef<CliProvider[]>([]);
  providersRef.current = providers;
  const [providerId, setProviderId] = useState('');
  const [liveStep, setLiveStep] = useState<TaskStep | null>(null);
  const [deadTaskId, setDeadTaskId] = useState<string | null>(null);
  const [heldTaskId, setHeldTaskId] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  // Whether history shows everything or just the most recent few.
  const [historyExpanded, setHistoryExpanded] = useState(false);
  // How many replies were unread when this node was opened, captured ONCE:
  // opening the tab marks them read, so a live count would move the divider
  // past the very replies it is meant to sit above. Counted rather than
  // timestamped because the count is already on screen as the badge.
  const [unreadAtOpen, setUnreadAtOpen] = useState(0);
  const endRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  // Held in a ref, not a dependency: the page recreates this callback on every
  // render, and depending on its identity made the mark-read effect re-run on
  // its own result — a PUT/refetch loop that hammered the API.
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  // Same for the poll below, which calls this when it settles: depending on it would
  // re-poll a parked conversation on every page render.
  const onPatchedRef = useRef(onPatched);
  onPatchedRef.current = onPatched;
  // Bumped when this panel sends a turn: a settled poll has stopped and the task id is unchanged.
  const [pollRestart, setPollRestart] = useState(0);
  // The (node, turn-count) pair this transcript was last marked read at, so a
  // re-render cannot re-send the same read.
  const markedRef = useRef<string | null>(null);

  const displayedNodeRef = useRef(draftKey);
  displayedNodeRef.current = draftKey;
  const reportAnswer = usePlanAnswer(onAnswer);
  const reloadMessages = useCallback(async (): Promise<void> => {
    const res = await getPlanMessages(repositoryId, nodeId);
    if (displayedNodeRef.current !== `${repositoryId}:${nodeId}`) return;
    reportAnswer(
      `${repositoryId}:${nodeId}`,
      res.messages.findLast((message) => message.role === 'assistant')?.id ?? null,
    );
    setMessages(res.messages);
    setConversations(res.conversations);
  }, [repositoryId, nodeId, reportAnswer]);

  useEffect(() => {
    let cancelled = false;
    setMessages([]);
    setConversations([]);
    setLiveStep(null);
    setShowHistory(false);
    setHistoryExpanded(false);
    markedRef.current = null;
    setUnreadAtOpen(unreadCount);
    setError(null);
    setProviderNotice(null);
    void reloadMessages().catch(() => {
      /* an empty transcript is the normal case, not an error worth showing */
    });
    return () => {
      cancelled = true;
      void cancelled;
    };
  }, [reloadMessages]);

  // Show the CLI that WILL run, not a placeholder: the server's own pick for
  // this repository (`resolveProvider`) is what the picker preselects.
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      api.get<CliProvidersResponse>('/cli-providers'),
      getPlanBuildClis(repositoryId).catch(() => ({ plannerCliProviderId: null })),
    ])
      .then(([res, clis]) => {
        if (cancelled) return;
        const enabled = res.providers.filter((p) => p.enabled);
        setProviders(enabled);
        setProviderId((current) => {
          // A conversation already under way owns the choice; see the poll.
          if (current) return current;
          const plannerId = clis.plannerCliProviderId;
          if (plannerId && enabled.some((p) => p.id === plannerId)) return plannerId;
          return res.defaultProviderId ?? '';
        });
      })
      .catch(() => {
        /* the picker is optional — without it the server picks the provider */
      });
    return () => {
      cancelled = true;
    };
  }, [repositoryId]);

  const chatForm = liveStep?.formSchema as FormSchema | null | undefined;
  const legacyField = chatForm?.fields.find((f) => f.id === 'message' && f.type === 'textarea');
  // The worker prefills the edit as `initialValue`; a row parked before that still carries `default`.
  const storedMessage =
    legacyField?.type === 'textarea'
      ? (legacyField.initialValue ?? legacyField.default)
      : undefined;
  const legacyMessage =
    typeof storedMessage === 'string' && storedMessage.length > PLAN_CHAT_MESSAGE_MAX_CHARS
      ? storedMessage
      : null;

  const firstUnreadId = firstUnreadMessageId(messages, unreadAtOpen);

  const groups = groupPlanConversations(messages, conversations);
  const live = liveConversation(groups);
  const liveTaskId = live?.taskId ?? null;
  // Parked means the step is holding the form open for the next turn — the one
  // state in which this panel can send anything to an existing conversation.
  const parked = isAwaitingFormInput(liveStep);
  const dead = liveTaskId !== null && deadTaskId === liveTaskId;
  const working = liveTaskId !== null && !parked && !dead;
  usePlanPending(reportActivity, sending || (working && heldTaskId !== liveTaskId));
  // A dead conversation takes no turn, parked or not: the api refuses it with 409 task_dead.
  const locked = working || dead;

  // Poll only while the live task is actually doing something. The step landing
  // on its form (or the task ending) is the signal to refetch and stop.
  useEffect(() => {
    if (!liveTaskId) {
      setLiveStep(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let polledDead = false;

    const poll = async (): Promise<void> => {
      try {
        const res = await api.get<{ task: Task; steps: TaskStep[] }>(`/tasks/${liveTaskId}`);
        if (cancelled) return;
        const step = res.steps.findLast((s) => s.stepId === PLAN_CHAT_STEP_ID) ?? null;
        const taskDead = isTaskDead(res.task);
        setLiveStep(step);
        setDeadTaskId(taskDead ? liveTaskId : null);
        setHeldTaskId(
          res.task.pausedAt != null || res.task.budgetParkedAt != null ? liveTaskId : null,
        );
        // A conversation already running has a provider of its own; the picker must show THAT
        // rather than what a new conversation would start with — and it is the STEP's CLI, not the
        // task's. Changing the CLI mid-conversation records a step choice for this task and
        // leaves the task column alone, so reading the column put the old CLI back while the new
        // one ran.
        // The picker offers enabled providers only, so only those can be preselected here.
        const [running] = stepCliProviderIds({
          step,
          taskCliProviderId: res.task.cliProviderId,
          listedProviderIds: new Set(providersRef.current.map((p) => p.id)),
        });
        if (running) setProviderId(running);
        const settled =
          !taskDead &&
          (isAwaitingFormInput(step) ||
            ['completed', 'cancelled', 'failed'].includes(res.task.status));
        if (settled || (taskDead && !polledDead)) {
          await reloadMessages();
          if (!cancelled) onPatchedRef.current();
        }
        if (settled) return;
        polledDead = taskDead;
      } catch {
        // Retry transient read failures at the same cadence while the task is displayed.
      }
      if (!cancelled) timer = setTimeout(() => void poll(), polledDead ? DEAD_POLL_MS : POLL_MS);
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [liveTaskId, reloadMessages, pollRestart]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);

  // The composer disables itself while the agent works, which takes the cursor
  // with it. Hand it back when the turn returns, so a reply can be typed
  // straight away instead of clicking into the box after every exchange.
  //
  // Only on the transition into "your turn": focusing on every render would
  // steal the caret from whatever the user was doing — reading history, editing
  // the CLI — the whole time a conversation is parked.
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !working) composerRef.current?.focus();
    wasWorking.current = working;
  }, [working]);

  // Opening the tab is what counts as reading. Not scroll position: a short
  // conversation never scrolls, so waiting for that would leave the badge on
  // forever. The stamp taken BEFORE the write is what the divider uses.
  useEffect(() => {
    if (messages.length === 0) return;
    const key = `${nodeId}:${messages.length}`;
    if (markedRef.current === key) return;
    markedRef.current = key;
    let cancelled = false;
    void markPlanNodeRead(repositoryId, nodeId)
      .then(() => {
        if (cancelled) return;
        onReadRef.current?.();
      })
      .catch(() => {
        /* a read marker that fails to save is not worth interrupting a chat */
      });
    return () => {
      cancelled = true;
    };
    // Keyed on the node and on how many turns exist, so a reply arriving while
    // the tab is open is marked read too — but only once per turn count.
  }, [repositoryId, nodeId, messages.length]);

  async function send(): Promise<void> {
    const message = draft.trim();
    if (!message) return;
    if (message.length > PLAN_CHAT_MESSAGE_MAX_CHARS) {
      setError(PLAN_CHAT_MESSAGE_LIMIT_TEXT);
      return;
    }
    setSending(true);
    setError(null);
    setDraft('');
    let sent = false;
    try {
      if (liveTaskId && parked) {
        // The STEP writes this turn into the transcript. Sending it here as
        // well would duplicate it and fork a second conversation.
        await submitPlanChatTurn(liveTaskId, message);
      } else {
        await startPlanChat(repositoryId, nodeId, {
          message,
          ...(providerId ? { cliProviderId: providerId } : {}),
        });
      }
      sent = true;
      // Clear only the submitted node, even if a different node is now open.
      setDraft('');
      setPollRestart((n) => n + 1);
      await reloadMessages();
      onPatched();
    } catch (err) {
      if (!sent && !drafts.has(draftKey)) setDraft(draft);
      const text = err instanceof Error ? err.message : 'Failed to send';
      // 409 from the submit route means the step is no longer holding a form —
      // the conversation ended under us. Re-read so the next attempt starts a
      // fresh one instead of retrying into the same wall.
      if ((err as ApiError)?.code === 'step_form_not_waiting') {
        await reloadMessages().catch(() => {});
        setError('That conversation has ended. Send again to start a new one.');
      } else {
        setError(text);
      }
    } finally {
      setSending(false);
    }
  }

  async function finish(): Promise<void> {
    if (!liveTaskId) return;
    setSending(true);
    setError(null);
    try {
      // A dead task refuses a form answer, a blank one included; Cancel is what it still takes.
      if (dead) await api.post(`/tasks/${liveTaskId}/action`, { action: 'cancel' });
      else await endPlanChat(liveTaskId);
      setPollRestart((n) => n + 1);
      await reloadMessages();
      onPatched();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to end the conversation');
    } finally {
      setSending(false);
    }
  }

  async function changeProvider(id: string): Promise<void> {
    setProviderNotice(null);
    setProviderId(id);
    if (!liveTaskId || !id) return;
    try {
      const result = await setPlanChatProvider(liveTaskId, id);
      setProviderNotice(sandboxKillNotice(result));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change the CLI');
    }
  }

  // Exactly one thing sits outside the history section: the conversation that
  // can still take a turn. Everything else IS history, including the newest
  // finished one — leaving that outside made the section look like it had
  // missed a conversation.
  //
  // Newest first inside history, so "show more" reveals older ones rather than
  // burying the recent ones under a fold.
  const history = groups.filter((g) => g !== live).reverse();
  const shown = historyExpanded ? history : history.slice(0, HISTORY_PREVIEW);
  const hiddenCount = history.length - shown.length;

  return (
    <div className="flex flex-col gap-2">
      {messages.length === 0 && (
        // Guidance, not an empty transcript. Inside the bordered box it wore the
        // same frame as the composer below it and read as a message someone had
        // already sent.
        <div className="flex gap-2 rounded-md border border-indigo-900 bg-indigo-950/30 px-3 py-2 text-xs text-indigo-200">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <p>
            Ask for a change to this part of the plan. The agent is given the WHOLE plan, so it can
            also patch nodes elsewhere when your request touches them.
          </p>
        </div>
      )}

      {/* Everything finished folded behind ONE heading. Loose conversation
          boxes stacked down the tab read as clutter the moment a node has been
          chatted about more than twice. */}
      {history.length > 0 && (
        <>
          <div className="rounded-md border border-neutral-800">
            <button
              type="button"
              aria-expanded={showHistory}
              onClick={() => setShowHistory((v) => !v)}
              className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left"
            >
              {showHistory ? (
                <ChevronDown className="h-3.5 w-3.5 text-neutral-500" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-neutral-500" />
              )}
              <span className="text-xs font-semibold text-neutral-100">Chat history</span>
              <span className="ml-auto text-[11px] text-neutral-500">{history.length}</span>
            </button>
            {showHistory && (
              <div className="flex flex-col gap-2 border-t border-neutral-800 p-2">
                {shown.map((g, i) => (
                  <ConversationGroup
                    key={g.taskId ?? `orphan-${i}`}
                    group={g}
                    defaultOpen={false}
                    firstUnreadId={firstUnreadId}
                    repositoryId={repositoryId}
                  />
                ))}
                {(hiddenCount > 0 || historyExpanded) && (
                  <button
                    type="button"
                    onClick={() => setHistoryExpanded((v) => !v)}
                    className="self-start text-xs text-indigo-300 underline"
                  >
                    {historyExpanded ? 'Show fewer' : `Show more history (${hiddenCount})`}
                  </button>
                )}
              </div>
            )}
          </div>
          {/* Generous space, not just a line: with several folded boxes in a
              column a hairline rule alone does not say where history ends and
              the live conversation begins. */}
          <hr className="my-3 border-neutral-800" />
        </>
      )}

      {providers.length > 0 && (
        // No visible label: the options name CLIs, so the word "CLI" beside
        // them only added a column of text to a tab that already has several.
        // The name moves to aria-label/title so it is still announced and
        // still explains itself on hover.
        <select
          aria-label="CLI that answers this conversation"
          title="CLI that answers this conversation"
          value={providerId}
          disabled={locked}
          onChange={(e) => void changeProvider(e.target.value)}
          className="h-7 w-full rounded-md border border-neutral-800 bg-neutral-950 px-2 text-xs text-neutral-100 disabled:opacity-50"
        >
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      )}

      {/* Directly above the composer, under the CLI that answers it: a live
          conversation belongs with the box you reply in, not stacked above the
          history section where it read as part of the history. */}
      {live && (
        <ConversationGroup
          group={live}
          defaultOpen
          firstUnreadId={firstUnreadId}
          repositoryId={repositoryId}
        />
      )}

      {working && (
        // The same status panel a running step wears on the task page, rather
        // than a line of grey text: this IS that step's status, and it should
        // not be quieter here than it is there.
        <div className="flex items-center gap-2 rounded-md border border-indigo-900/50 bg-indigo-950/30 px-3 py-2 text-xs text-indigo-300">
          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-indigo-400" />
          {liveStep?.statusMessage ?? 'Thinking…'}
        </div>
      )}

      {liveTaskId && (
        <p className="text-[11px] text-neutral-500">
          The conversation runs as a task —{' '}
          <Link
            href={`/tasks/${liveTaskId}`}
            onClick={() =>
              rememberTaskOrigin(`/tasks/${liveTaskId}`, planOrigin(repositoryId, nodeId))
            }
            className="text-indigo-300 underline"
          >
            open it
          </Link>{' '}
          to watch what the agent is doing.
        </p>
      )}

      {parked && chatForm?.description && (
        <MarkdownView body={chatForm.description} className="text-xs text-neutral-400" />
      )}
      {parked && legacyMessage && (
        <Button size="sm" variant="secondary" onClick={() => setDraft(legacyMessage)}>
          Edit stored message
        </Button>
      )}
      <textarea
        ref={composerRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={3}
        disabled={locked}
        placeholder="e.g. split Auth into signup and login, and note that the mobile app depends on both"
        className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 disabled:opacity-50"
      />
      <MarkdownView
        body={`${draft.trim().length.toLocaleString('en-US')} / ${PLAN_CHAT_MESSAGE_MAX_CHARS.toLocaleString('en-US')} characters`}
        className="text-xs text-neutral-500"
      />
      <FormError message={error} />
      <TaskActionNotice notice={providerNotice} />
      <div className="flex gap-2">
        <Button size="sm" onClick={() => void send()} disabled={sending || locked || !draft.trim()}>
          {sending ? 'Sending…' : 'Send'}
        </Button>
        {(parked || dead) && (
          <Button size="sm" variant="secondary" disabled={sending} onClick={() => void finish()}>
            End conversation
          </Button>
        )}
      </div>
      <div ref={endRef} />
    </div>
  );
}

/** One conversation, foldable. Ended ones say so in the header — a dead
 *  conversation that looks live invites a reply nothing will read. */
function ConversationGroup({
  group,
  defaultOpen,
  firstUnreadId,
  repositoryId,
}: {
  group: PlanChatGroup;
  defaultOpen: boolean;
  firstUnreadId?: string | null;
  repositoryId: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // A live conversation is named by what it is; a finished one by WHEN it
  // happened, since that is what tells two of them apart in a list.
  const note = OUTCOME_NOTE[group.status ?? ''];
  const label = group.ended
    ? `${startedLabel(group.messages[0]?.createdAt)}${note ? ` (${note})` : ''}`
    : 'Current conversation';
  return (
    <div className="rounded-md border border-neutral-800">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 text-neutral-500" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-neutral-500" />
        )}
        <span className="text-xs font-semibold text-neutral-100">{label}</span>
        <span className="ml-auto text-[11px] text-neutral-500">{group.messages.length}</span>
      </button>
      {open && (
        <div
          // Resizable like a textarea, and capped by nothing: people with tall
          // screens want more conversation on screen, and a fixed box cannot
          // give it to them. A default height rather than max-height, because
          // max-height would clamp whatever the user dragged it to.
          style={{ height: '18rem' }}
          className="min-h-24 resize-y overflow-y-auto border-t border-neutral-800 p-2"
        >
          {group.messages.map((m) => (
            <div key={m.id} className="mb-2">
              {m.id === firstUnreadId && (
                <div className="mb-2 flex items-center gap-2">
                  <span className="h-px flex-1 bg-indigo-500/40" />
                  <span className="text-[10px] uppercase tracking-wide text-indigo-300">New</span>
                  <span className="h-px flex-1 bg-indigo-500/40" />
                </div>
              )}
              {/* Indigo for the speaker so a turn is findable while scanning a
                  long transcript; the neutral-600/700 pair it used before was
                  barely legible on this background. */}
              <p className="text-[11px] uppercase tracking-wide text-indigo-300">
                {/* The CLI that answered rides on the label as a tooltip: it is
                    worth being able to ask, and not worth a line of its own in
                    every turn. */}
                <span title={m.cliLabel ? `Answered by ${m.cliLabel}` : undefined}>
                  {m.role === 'user' ? 'You' : 'Agent'}
                </span>
                {stamp(m.createdAt) && (
                  // Not uppercased with the speaker: a date in caps is harder
                  // to read than the word beside it.
                  <span className="ml-1 normal-case text-neutral-400">({stamp(m.createdAt)})</span>
                )}
                {m.role === 'assistant' && <ChangeBadge patch={m.patch} />}
              </p>
              {/* No cap and no scroller of its own: the transcript above is
                  already scrolling, and a scrollbar inside a scrollbar makes a
                  long reply almost unreadable. */}
              <MarkdownView body={m.body} className="max-h-none overflow-visible px-0 py-1" />
              <TaskProposalCard
                patch={m.patch}
                repositoryId={repositoryId}
                nodeId={m.nodeId}
                messageId={m.id}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Amber for a partial turn: some of what the agent sent did not land, which is the
 *  needs-a-person meaning amber has everywhere else in this UI. */
const BADGE_TONE = {
  unchanged: 'text-neutral-500',
  changed: 'text-emerald-400',
  partial: 'text-amber-300',
} as const;

/** The count beside an assistant turn. The wording is `changeBadge`'s; this only
 *  maps its tone to a colour. */
function ChangeBadge({ patch }: { patch: unknown }) {
  const badge = changeBadge(patch);
  if (!badge) return null;
  return <span className={`ml-1.5 normal-case ${BADGE_TONE[badge.tone]}`}>· {badge.text}</span>;
}

/**
 * The agent's offer to run a multi-node change as one task.
 *
 * Rendered from the turn's own stored patch rather than from step output, which
 * is why it survives a reload and a page revisit: the plan_chat step's revise
 * loop resets its row every turn, and a button living there would vanish with it.
 *
 * Indigo, not amber. Amber in this UI means blocked / stale / needs-a-person, and
 * this is an offer nobody has to take.
 */
function TaskProposalCard({
  patch,
  repositoryId,
  nodeId,
  messageId,
}: {
  patch: PlanMessage['patch'];
  repositoryId: string;
  /** The turn's own node and id — the address the create form reads the
   *  proposal back from. */
  nodeId: string;
  messageId: string;
}) {
  const proposal = taskProposal(patch);
  if (!proposal) return null;
  const count = proposal.nodeRefs.length;
  return (
    <div className="mt-1 flex flex-col gap-2 rounded-md border border-indigo-900 bg-indigo-950/30 px-3 py-2 text-xs text-indigo-200">
      <p className="flex items-start gap-2">
        <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{proposal.reason}</span>
      </p>
      <p className="text-indigo-300/80">
        {/* The role is the consequential half of the offer and the create form
            asks about it again, so state it here rather than let the button
            imply something the next screen contradicts. */}
        One task across {count} node{count === 1 ? '' : 's'}
        {proposal.role === 'implements'
          ? ' — they go green when it finishes.'
          : ' — recorded as affected; none marked done.'}
      </p>
      <LinkButton
        href={`/tasks/new?${new URLSearchParams({
          repositoryId,
          planNodeIds: proposal.nodeRefs.join(','),
          planNodeRole: proposal.role,
          proposalNode: nodeId,
          proposalMessage: messageId,
          fromPlanChat: '1',
        }).toString()}`}
        onClick={() => rememberTaskOrigin('/tasks/new', planOrigin(repositoryId))}
        className="self-start"
        size="sm"
      >
        Start this as one task
      </LinkButton>
    </div>
  );
}
