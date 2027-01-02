import { CLAIM_PARK_MESSAGE, type TaskClaimParkView } from '@haive/shared/task-claim-paths';
import { DAG_BLOCKED_BY_MARKER, dagBlockerReason } from '@haive/shared/step';
import { taskMayRunWithoutRepository } from '@haive/shared/task-scratch';
import {
  leftCommittedMerges,
  leftOpenMerges,
  type MergeLeftOpenOutcome,
} from '@haive/shared/merge-left-open';
import { parseUpgradeInstant } from './upgrade-time';
import { parseStepId } from '@haive/shared/modularity';

/** Banner visibility for step cards, invocation terminals and attachment rows.
 *
 *  ONE RULE: a message column is display copy, not state. `task_steps.status_message`,
 *  `task_steps.error_message` and `cli_invocations.status_message` all outlive the thing they
 *  describe — a park whose loop ended leaves its last line behind, a step that failed once and
 *  succeeded later keeps its error text, an invocation that got picked up immediately can be
 *  labelled "queued" by a write that lost a race. So a banner must be gated on the STRUCTURAL
 *  column that proves the state, and the message used only as the words inside it.
 *
 *  Rendering off the presence of copy produced three separate bugs in one day: two live
 *  "waiting for a slot" banners on one task, a `done` step showing "cli invocation failed" with a
 *  Retry button, and a running CLI advertising "Queued — machine at capacity". These predicates
 *  exist so that decision lives in one tested place instead of being re-derived per call site.
 */

/** The RAG disclosure is available once an agent starts; unfinished steps can
 *  still receive queries. Finished empty steps keep an aligned informational row. */
export function stepRagStatsState(step: {
  status: string;
  cliInvocationCount: number;
  startedAt: string | Date | null;
  ragQueryCount: number;
}): 'hidden' | 'unused' | 'queries' {
  if (step.cliInvocationCount === 0 || !step.startedAt) return 'hidden';
  const finished = step.status === 'done' || step.status === 'failed' || step.status === 'skipped';
  return finished && step.ragQueryCount === 0 ? 'unused' : 'queries';
}

/** Usage stamps are collected only for done attempts. Retry, Resume, loops and re-offered forms can
 *  reuse its row with its old figures; those figures have no meaning while it is open. */
export function showsStepUsageStamp(step: { status: string }): boolean {
  return step.status === 'done';
}

/** Copy shown in place of a queue/park line while execution is paused.
 *
 *  Pause gates job PICKUP, never work already in flight, so this replaces the copy of things
 *  that are WAITING and nothing else. A run that was already started keeps reporting itself as
 *  running, because it genuinely still is — the sandbox keeps going and its output keeps
 *  streaming. Getting that split backwards in either direction is a lie: relabel a running CLI
 *  and the user thinks their in-flight work stopped; leave a queued one alone and the UI claims
 *  a slot is coming that nothing will hand out until the switch flips. */
export const PAUSED_WAIT_TEXT =
  'Paused — execution is paused, so this will not start until it resumes.';

/** Copy for a queued run that never wrote a status line of its own — which is nearly all of
 *  them, and by design.
 *
 *  Nothing is written at enqueue. A mark there used to fire when every slot happened to be busy
 *  at `queue.add`, which split ONE fan-out across two sentences (the jobs that lost that race
 *  got "machine at capacity", the rest got this line) and named a reason it could not know.
 *  This copy is deliberately vague about the REASON instead: a run can be held by the pause
 *  gate, the per-task agent cap or the runtime-holder reserve, and only a gate that actually
 *  deferred the job knows which — so only a gate writes a specific line (markWaiting in
 *  worker queues/cli-exec/agent-reserve.ts), and its words then replace these.
 *
 *  Supplying words here rather than returning null is what stops a queued run falling through to
 *  whatever a caller shows next — which is how a queued verifier terminal ended up displaying its
 *  STEP's live "Waiting for AI analysis..." in running-blue, i.e. reporting another terminal's
 *  work as its own. */
export const QUEUED_WAIT_TEXT =
  'Queued — this run has not started yet. It begins automatically when a slot frees.';

/** The step fields the banner rules read. Dates accept a `Date` or an ISO string. */
export interface StepBannerRow {
  status: string;
  claimWaitId?: string | null;
  stepId?: string;
  mergeResolveState?: { phase: string; baseBranch: string; pushed?: boolean } | null;
  statusMessage: string | null;
  errorMessage: string | null;
  /** Runtime-slot park marker. Non-null iff the step is queued for capacity right now. */
  waitingStartedAt: Date | string | null;
  integrationWait?: {
    causes: readonly {
      requirementId: string;
      categoryId: string | null;
      providerId: string | null;
      connectionId: string | null;
      reason: string;
    }[];
  } | null;
}

/** Copy for the amber "queued for a runtime slot" panel, or null when the step is not parked.
 *
 *  Gated on the marker, never on the message: the park writes its queue line to status_message
 *  and a loop whose chain ended cannot clear its own line, so a step nothing was driving kept
 *  advertising a live wait next to the real one. `taskEnded` suppresses it outright — a cancelled
 *  or completed task can still hold a marker, and nothing is queued there. `dead` does the same:
 *  nothing drives a dead task's park loop either. */
export function parkBanner(
  step: StepBannerRow,
  opts: { taskEnded: boolean; paused?: boolean; dead?: boolean },
): { text: string } | null {
  if (opts.taskEnded || opts.dead || step.claimWaitId) return null;
  if (step.status !== 'pending') return null;
  if (step.waitingStartedAt == null) return null;
  // Paused overrides the stored queue line. The park marker is still the thing that proves the
  // step is waiting — pause only changes WHY it is waiting, and the stored copy ("Waiting for a
  // free runtime slot — #1 of 2…") would otherwise promise a slot that no one is handing out. The
  // statusMessage guard is skipped here for the same reason: under pause the step is provably
  // waiting whether or not the park ever wrote its line.
  if (opts.paused) return { text: PAUSED_WAIT_TEXT };
  if (step.integrationWait?.causes.length) {
    const causes = step.integrationWait.causes.map((cause) => {
      const target = codeSpan(cause.providerId ?? cause.categoryId ?? 'integration');
      const requirement = codeSpan(cause.requirementId);
      if (cause.reason === 'connection-unavailable')
        return `The selected account for ${requirement} (${target}) needs reconnecting.`;
      if (cause.reason === 'module-draining')
        return 'Module draining; new dependencies are held until its drain is cancelled or it is reactivated.';
      if (cause.reason === 'module-busy') return 'Module is being changed; checking again shortly.';
      if (cause.reason === 'provider-deactivated')
        return `The provider for ${requirement} (${target}) has a deactivated module. Ask an administrator to reactivate it.`;
      if (cause.reason === 'provider-disabled')
        return `The provider for ${requirement} (${target}) is disabled. Ask an administrator to enable it.`;
      return `The integration ${requirement} (${target}) is unavailable.`;
    });
    return {
      text: `${causes.join(' ')} Open [Settings → Integrations](/settings/integrations) to check the selected account. This step resumes automatically when its requirements resolve.`,
    };
  }
  if (!step.statusMessage) return null;
  return { text: step.statusMessage };
}

// Older 06c reports copied the marker into a parenthesized code span. Match its original
// delimiter because the saved reason may end partway through its JSON or contain backticks.
const savedBlocker = new RegExp('\\((`+) ?(' + DAG_BLOCKED_BY_MARKER + '.*?) ?\\1\\)', 'g');

export function stepDisplayText(text: string): string {
  if (!text.includes(DAG_BLOCKED_BY_MARKER)) return text;
  return text.replace(savedBlocker, (_, ticks: string, marker: string) => {
    const reason = dagBlockerReason(marker);
    const pad = reason.endsWith('`') ? ' ' : '';
    return `(${ticks}${pad}${reason}${pad}${ticks})`;
  });
}

export function stepOutputText(output: unknown): string {
  return JSON.stringify(
    output,
    (key, value: unknown) => {
      if (typeof value !== 'string') return value;
      if (key === 'reason') return dagBlockerReason(value);
      return key === 'degradedNote' ? stepDisplayText(value) : value;
    },
    2,
  );
}

/** Copy for the red failure panel, or null.
 *
 *  Suppressed once the row has ENDED WELL, where error_message means one of two things and
 *  neither is a failure to show: stale text from an earlier attempt that later succeeded, or —
 *  deliberately — a fix-loop diagnosis. `fixLoopOnError` steps write `status: 'done'` TOGETHER
 *  WITH errorMessage to route a thrown failure back to implementation, so the column is the
 *  payload of a routing decision there. That is also why this rule cannot be a DB constraint or a
 *  nulling trigger: enforcing "done implies no error" would destroy the diagnosis. */
export function failureBanner(
  step: StepBannerRow,
  opts: { taskStatus?: string } = {},
): { text: string } | null {
  if (!step.errorMessage) return null;
  if (step.status === 'done' || step.status === 'skipped') return null;
  // A stored push failure can predate cancel. Its recovery advice belongs to the current
  // task state; identify it by the merge phase, never by matching its error wording.
  if (
    opts.taskStatus === 'cancelled' &&
    step.status === 'failed' &&
    step.stepId === '12-worktree-cleanup' &&
    step.mergeResolveState?.phase === 'pushing' &&
    step.mergeResolveState.pushed !== true
  ) {
    return {
      text: `The local ${codeSpan(step.mergeResolveState.baseBranch)} keeps its commits, but its push may not have finished. This task was cancelled. Push ${codeSpan(step.mergeResolveState.baseBranch)} manually from the repository terminal if you want to publish it.`,
    };
  }
  if (step.errorMessage.includes(DAG_BLOCKED_BY_MARKER)) {
    // The executor separates the issues in an environment halt with a pipe. The list bracket
    // is required so prose that only quotes the marker keeps its words.
    const marker = new RegExp(DAG_BLOCKED_BY_MARKER + '\\[.*?(?= \\| |$)', 'g');
    return { text: step.errorMessage.replace(marker, dagBlockerReason) };
  }
  return { text: step.errorMessage };
}

/** The model-identity fields the banner rule reads. Mirrors `ModelIdentity` in
 *  @haive/shared; declared locally because this package reads the shared barrel only
 *  through subpaths (importing it whole pulls ioredis -> dns into the bundle). */
export interface ModelIdentityRow {
  requested: string | null;
  served: string | null;
  match: 'exact' | 'differs' | 'unknown';
}

/** Copy for the "the model that answered is not the one configured" warning, or null.
 *
 *  Gated on `match`, which is computed once at capture from the two model strings —
 *  never on any message column, and never by re-comparing requested/served here. A
 *  second comparison at the call site is a second place for the rule to drift, and
 *  the whole point of `match` is that the decision was made where the evidence was.
 *
 *  Silent for 'unknown' on purpose. That is the PERMANENT state for codex and amp,
 *  whose CLIs report no model at all — warning there would put a banner nobody can
 *  act on next to every one of those runs, and it would say "we could not check"
 *  in the visual language of "something is wrong". */
export function modelIdentityBanner(
  identity: ModelIdentityRow | null | undefined,
): { text: string } | null {
  if (!identity || identity.match !== 'differs') return null;
  return {
    text:
      `Model mismatch: configured ${identity.requested ?? 'unknown'}, ` +
      `but ${identity.served ?? 'unknown'} answered.`,
  };
}

/** The invocation fields the banner rules read. */
export interface InvocationBannerRow {
  startedAt: Date | string | null;
  statusMessage: string | null;
}

/** Which banner an ACTIVE invocation shows, or null when it has nothing to say.
 *
 *  `queued` strictly before the run begins (`startedAt == null`) and `running` after — the
 *  structural split, so a started invocation can never present itself as waiting for a slot even
 *  if its copy still says so. Callers decide styling (amber vs blue) and whether a `running`
 *  banner is worth the space; this only decides which state the copy belongs to. */
export function invocationBanner(
  inv: InvocationBannerRow,
  opts: { paused?: boolean } = {},
): { kind: 'queued' | 'running'; text: string } | null {
  const queued = inv.startedAt == null;
  // Only the queued half is relabelled — see PAUSED_WAIT_TEXT. A started invocation under pause
  // is still a live sandbox streaming output, so its copy is left exactly as it was.
  if (opts.paused && queued) return { kind: 'queued', text: PAUSED_WAIT_TEXT };
  // A queued run always has something to say, because `startedAt == null` PROVES it is waiting
  // whether or not the queue ever wrote a line for it. Only a STARTED run can be silent: there
  // the message is the whole content, and an absent one means nothing to report.
  if (!inv.statusMessage) return queued ? { kind: 'queued', text: QUEUED_WAIT_TEXT } : null;
  return { kind: queued ? 'queued' : 'running', text: inv.statusMessage };
}

/** The attachment fields the archive rule reads. Both optional: an api that predates them sends
 *  neither, and that has to read as "nothing to say". */
export interface ArchiveBannerRow {
  expandedAt?: Date | string | null;
  expansionNote?: string | null;
}

/** Copy for the amber "this archive did not fully expand" line under an attachment, or null.
 *
 *  Gated on `expandedAt`, the stamp proving the worker ran the expansion the note describes.
 *  Nothing writes a note without it today, since both land in one UPDATE. But a path that cleared
 *  the stamp to force a re-expansion would leave the old line describing a run about to be redone. */
export function archiveExpansionBanner(a: ArchiveBannerRow): { text: string } | null {
  if (a.expandedAt == null || !a.expansionNote) return null;
  return { text: a.expansionNote };
}

/** The event rows the left-open merge banner reads. */
export interface LeftMergeEventRow {
  eventType: string;
  payload: Record<string, unknown> | null;
}

export interface LeftMergeBanner {
  /** One report: its directory and the commit that was being merged. */
  key: string;
  dir: string;
  mergeHead: string;
  /** The branch that was being merged. */
  ref: string;
  /** True while the merge is still reported open: the person may abort it. */
  canAbort: boolean;
  /** Refused attempts so far; a new one means the last request came back. */
  refusals: number;
  /** Markdown. */
  text: string;
}

const LEFT_MERGE_OUTCOME_LABEL: Record<Exclude<MergeLeftOpenOutcome, 'refused'>, string> = {
  aborted: 'Merge aborted:',
  moved: 'Merge left as it is:',
  'aborted-by-next': 'Merge aborted by another task:',
};

function codeSpan(value: string): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${value}${fence}`;
}

/** The merges a cancelled task left open, one banner each: offering the abort while the report is
 *  unsettled, then the settled outcome's words. Gated on the `merge.left_open` events and on a
 *  matching `merge.left_open_settled` one, never on a message column; only a cancelled task has any. */
export function leftMergeBanners(
  events: readonly LeftMergeEventRow[],
  opts: { taskStatus: string },
): LeftMergeBanner[] {
  if (opts.taskStatus !== 'cancelled') return [];
  return leftOpenMerges(events).map((m) => {
    const where = `${codeSpan(m.ref)} in ${codeSpan(m.dir)}`;
    const refusals = m.refused?.count ?? 0;
    if (m.settled === null) {
      const last = m.refused ? ` The last attempt was not carried out: ${m.refused.reason}` : '';
      return {
        key: `${m.dir}\0${m.mergeHead}`,
        dir: m.dir,
        mergeHead: m.mergeHead,
        ref: m.ref,
        canAbort: true,
        refusals,
        text: `A merge of ${where} was left open when this task was cancelled. Aborting it puts that checkout back to how it was before the merge started.${last}`,
      };
    }
    return {
      key: `${m.dir}\0${m.mergeHead}`,
      dir: m.dir,
      mergeHead: m.mergeHead,
      ref: m.ref,
      canAbort: false,
      refusals,
      text: `${LEFT_MERGE_OUTCOME_LABEL[m.settled.outcome]} ${where}. ${m.settled.reason}`.trim(),
    };
  });
}

export interface DeadTaskRow {
  status: string;
  /** Absent on an api that predates the column, which reads as alive. */
  deadAt?: Date | string | null;
  deadReason?: string | null;
}

export interface DeadStepRow {
  stepId: string;
  /** `missing`: the module is not installed; otherwise it is installed without this step. */
  module: { id: string; name: string | null; missing: boolean } | null;
}

/** Structural: `dead_at` set on a task not cancelled or completed. Never `dead_reason`, which is copy. */
export function isTaskDead(task: DeadTaskRow): boolean {
  return task.deadAt != null && task.status !== 'cancelled' && task.status !== 'completed';
}

function codeList(values: readonly string[]): string {
  const spans = values.map(codeSpan);
  return spans.length > 1 ? `${spans.slice(0, -1).join(', ')} and ${spans.at(-1)}` : spans.join('');
}

const DEAD_LEAD = 'This task is dead:';
const DEAD_TAIL = 'and the worker restarts; until then you can only cancel it.';

/** Markdown for a dead task's banner, one sentence per kind of unresolved step; null while alive. */
export function deadBanner(
  task: DeadTaskRow,
  steps: readonly DeadStepRow[],
): { text: string } | null {
  if (!isTaskDead(task)) return null;
  const notInstalled = new Map<string, string>();
  const noLongerProvided = new Map<string, { label: string; stepIds: string[] }>();
  const custom: string[] = [];
  const core: string[] = [];
  for (const { stepId, module } of steps) {
    if (module?.missing) {
      notInstalled.set(module.id, module.name || module.id);
    } else if (module) {
      const entry = noLongerProvided.get(module.id) ?? {
        label: module.name || module.id,
        stepIds: [],
      };
      entry.stepIds.push(stepId);
      noLongerProvided.set(module.id, entry);
    } else if (parseStepId(stepId)?.kind === 'custom') {
      custom.push(stepId);
    } else {
      core.push(stepId);
    }
  }
  const sentences: string[] = [];
  if (notInstalled.size > 0) {
    const one = notInstalled.size === 1;
    const names = codeList([...notInstalled.values()]);
    sentences.push(
      `This task needs the ${one ? 'module' : 'modules'} ${names}, which ${one ? 'is' : 'are'} not installed. ` +
        `Nothing runs on it until ${one ? 'the module is' : 'they are'} installed again ${DEAD_TAIL}`,
    );
  }
  for (const { label, stepIds } of noLongerProvided.values()) {
    sentences.push(
      `${DEAD_LEAD} the module ${codeSpan(label)} no longer provides ${codeList(stepIds)}. ` +
        `Nothing runs on it until the module provides what it needs again ${DEAD_TAIL}`,
    );
  }
  if (custom.length > 0) {
    sentences.push(
      `${DEAD_LEAD} its prompt ${custom.length === 1 ? 'step' : 'steps'} ${codeList(custom)} ` +
        'cannot be read from what the task was created with; cancel it.',
    );
  }
  if (core.length > 0) {
    sentences.push(
      `${DEAD_LEAD} its run list names steps this install does not have: ${codeList(core)}. You can only cancel it.`,
    );
  }
  if (sentences.length === 0) {
    sentences.push(
      task.deadReason
        ? `${DEAD_LEAD} ${task.deadReason}`
        : `${DEAD_LEAD} a step it needs is no longer available. You can only cancel it.`,
    );
  }
  return { text: sentences.join('\n\n') };
}

export interface TaskStopRow {
  reason: string;
  moduleId: string | null;
}

/** Words for a task stopped by turning its module off; keyed on the stop record, not the error. */
export function moduleStopBanner(
  task: { status: string },
  stop: TaskStopRow | null | undefined,
): { text: string } | null {
  if (task.status !== 'failed' || stop?.reason !== 'module_deactivated' || !stop.moduleId) {
    return null;
  }
  return {
    text: `Stopped because the module ${stop.moduleId} was turned off by an administrator.`,
  };
}

/** A terminal system-upgrade attempt, newer than this page's launch when there is one.
 *  The API suppresses attempts superseded by a real run; copy never determines visibility. */
export function upgradeAttemptBanner(
  attempt:
    | { status: string; startedAt: string; error: string | null; toVersion: string }
    | null
    | undefined,
  launchStartedAt?: number,
): { kind: 'refused' | 'failed'; text: string } | null {
  if (!attempt || (attempt.status !== 'refused' && attempt.status !== 'failed')) return null;
  const startedAt = parseUpgradeInstant(attempt.startedAt);
  if (
    !Number.isFinite(startedAt) ||
    (launchStartedAt !== undefined && startedAt <= launchStartedAt)
  )
    return null;
  const title = attempt.status === 'refused' ? 'Upgrade refused' : 'Upgrade failed';
  return {
    kind: attempt.status,
    text: `${title} (${codeSpan(attempt.toVersion)}). ${attempt.error ?? 'The updater stopped before starting the upgrade.'}`,
  };
}

export const CANCEL_FINISHED = 'task.cancel_finished';

/** The filtered task events arrive oldest first. */
export function latestCancelFinish(events: readonly LeftMergeEventRow[]) {
  return events.findLast((event) => event.eventType === CANCEL_FINISHED);
}

export function cancelCleanupBanner(
  events: readonly LeftMergeEventRow[],
  opts: { taskStatus: string; pollExpired: boolean; hasReadEvents: boolean },
): { text: string } | null {
  if (opts.taskStatus !== 'cancelled') return null;
  const finish = latestCancelFinish(events);
  if (finish?.payload?.abandoned === true) {
    const reason = typeof finish.payload.reason === 'string' ? finish.payload.reason.trim() : '';
    const detail = reason ? ` (${reason})` : '';
    const reload = opts.pollExpired ? ' Reload later for an update on merge recovery.' : '';
    return {
      text: `Cleanup was abandoned${detail}. A worktree or sandbox may remain.${reload}`,
    };
  }
  if (!opts.pollExpired) return null;
  if (!opts.hasReadEvents) {
    return { text: 'Cancellation cleanup status could not be read. Reload later for an update.' };
  }
  return {
    text: finish
      ? 'Merge recovery is still pending. Reload later for an update.'
      : 'Cancellation cleanup is still running. Reload later for an update.',
  };
}

/** A cancelled task's landed-merge report is structural evidence, independent of step copy. */
export function leftCommittedMergeBanner(
  events: readonly LeftMergeEventRow[],
  opts: { taskStatus: string; isOwner?: boolean },
) {
  if (opts.taskStatus !== 'cancelled') return null;
  const merge = leftCommittedMerges(events)[0];
  if (!merge) return null;
  const labels = {
    undone: 'Merge undone:',
    moved: 'Merge left as it is:',
    refused: 'Undo refused:',
  };
  // The API admits owner recovery after either finish marker, including abandonment.
  const canRecover = opts.isOwner === true && latestCancelFinish(events) !== undefined;
  const canUndo =
    canRecover &&
    merge.settled === null &&
    merge.mergeStage === 'feature' &&
    typeof merge.featureBranch === 'string' &&
    typeof merge.featureSha === 'string' &&
    merge.pushed !== true &&
    merge.hostCheckout !== true &&
    merge.repoPath !== '/host-fs' &&
    !merge.repoPath.startsWith('/host-fs/');
  const canResync = merge.resyncOwed && canRecover;
  return {
    dir: merge.dir,
    baseShaAfter: merge.baseShaAfter,
    canUndo,
    resyncOwed: merge.resyncOwed,
    canResync,
    refusals: merge.refused?.count ?? 0,
    confirm: `Move the local branch ${codeSpan(merge.landedOn)} from ${codeSpan(merge.baseShaAfter)} back to ${codeSpan(merge.baseShaBefore)}. Undo runs only if this is still the task's own unpushed merge and no task holds the checkout. A deleted feature branch is re-created at its recorded tip. Local changes are kept.`,
    text: merge.settled
      ? `${labels[merge.settled.outcome]} ${merge.settled.reason}${merge.resyncOwed ? ' The project files were not re-synced. Retry to finish recovery.' : ''}`
      : merge.refused
        ? `Undo refused: ${merge.refused.reason}`
        : `This task's merge stays committed on ${codeSpan(merge.landedOn)} and was not undone when the task was cancelled.`,
  };
}

/** Automatic unusable-reply retries, proven by the host's rejection events. Total calls
 *  include successful planned continuations and cannot prove a retry. Missing evidence
 *  from an older API is silent. Loop steps already present their iteration history. */
export function rejectedReplyBanner(step: {
  rejectedReplyCount?: number;
  iterationCount: number;
}): { text: string } | null {
  const count = step.rejectedReplyCount ?? 0;
  if (count < 1 || step.iterationCount !== 0) return null;
  return {
    text:
      count === 1
        ? 'An earlier attempt produced output this step could not use, so it re-ran automatically. The latest run is shown below.'
        : `${count} earlier attempts produced output this step could not use, so it re-ran automatically. The latest run is shown below.`,
  };
}

/** A NULL FK proves a deleted repository unless this task was explicitly created repo-less. */
export function taskRepositoryDeleted(task: {
  repositoryId?: string | null;
  type?: string;
  metadata?: unknown;
}): boolean {
  return (
    task.repositoryId === null &&
    !taskMayRunWithoutRepository({ type: task.type ?? '', metadata: task.metadata })
  );
}

/** Structural replacement state only; repository status_message can outlive its rebuild. */
export function checkoutSessionBanner(
  status: string | undefined,
  suspended: boolean,
): string | null {
  if (!suspended && status === 'ready') return null;
  if (!status) return null;
  return status === 'ready'
    ? 'The repository is ready. Reopen the session explicitly. Editor unsaved buffers were kept for review; compare them with the rebuilt files before saving.'
    : 'The checkout is unavailable. Reopening sessions is paused. A rebuild stops running terminal, Editor and runtime commands; unsaved Editor buffers are kept for review.';
}

/** Repository replacement waits/failures are keyed on a durable code, never stale copy. */
export function checkoutPreparationBanner(repo: {
  status: string;
  checkoutSessionReason?: string | null;
}): { text: string; waiting: boolean } | null {
  if (!repo.checkoutSessionReason || (repo.status !== 'cloning' && repo.status !== 'error'))
    return null;
  if (repo.checkoutSessionReason === 'ddev_restore_owed') {
    return {
      waiting: false,
      text: "The checkout was not replaced and no container was stopped: a task's DDEV database is still owed a restore and may hold unsaved work. Make the checkout usable in place, then retry from the repository card. Rebuild DDEV becomes available once the checkout is ready, and discards changes since the snapshot. Cancelling that task discards its database and its worktree, including uncommitted changes.",
    };
  }
  const reasons: Record<string, string> = {
    draining: 'Waiting for Terminal, Editor and runtime opens to finish before stopping sessions.',
    foreign_container:
      'A container belonging to another installation still mounts this checkout. Resolve its ownership before retrying.',
    container_remains:
      'A session container remains after removal. Inspect and remove the blocked container before retrying.',
    docker_unknown: 'Docker could not confirm that session containers stopped.',
    session_transport_unknown: 'Session notifications could not be delivered.',
    drain_timeout: 'An in-flight session open did not finish within the drain deadline.',
    already_suspending: 'Another session suspension is still in progress.',
  };
  const waiting = repo.status === 'cloning';
  return {
    waiting,
    text: `${reasons[repo.checkoutSessionReason] ?? 'Session suspension needs repair.'} (${repo.checkoutSessionReason}) ${waiting ? 'Retrying within the 30-minute preparation deadline.' : 'Automatic retries ended. Repair the cause and Retry.'} The checkout has not moved.`,
  };
}

/** The API projects only the structurally current claim park. This rule owns
 * prominence; stored messages supply hold words only after that structural gate. */
export function claimParkBanner(
  park:
    | (Pick<TaskClaimParkView, 'proceedAvailable'> & { state: string } & {
        holders: readonly { waitingOnPerson: boolean }[];
      })
    | null
    | undefined,
  opts: { paused?: boolean; statusMessage?: string | null } = {},
): { text: string; primary: boolean } | null {
  if (!park || !['waiting', 'resuming'].includes(park.state)) return null;
  const primary = park.proceedAvailable && park.holders.some((holder) => holder.waitingOnPerson);
  const hold = opts.paused
    ? PAUSED_WAIT_TEXT
    : opts.statusMessage && opts.statusMessage !== CLAIM_PARK_MESSAGE
      ? opts.statusMessage
      : null;
  const text = primary
    ? 'Deferred work overlaps another task. A holder has been waiting on a person past the configured threshold.'
    : park.state === 'resuming'
      ? 'The claim park is resuming after a release.'
      : 'Deferred work is waiting for overlapping work in another task.';
  return { primary, text: hold ? `${text} ${hold}` : text };
}
