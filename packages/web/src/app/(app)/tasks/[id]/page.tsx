'use client';
import { ModuleTaskTabPanel } from '@/components/module-task-tab-panel';
import { moduleTaskTabs, type ModuleTaskTabKey } from '@/lib/module-task-tabs';
import { moduleTaskTabLoaders } from '@/generated/module-task-tabs';
import { useModules } from '@/lib/use-modules';
import { TaskActionNotice } from '@/components/task-action-notice';
import type { TaskActionNotice as ActionNotice } from '@/lib/task-state';

import { PromptTierUnknownList } from '@/components/prompt-tier-unknown';

import { DerivedTaskWarnings } from '@/components/derived-task-warnings';
import { PostLoginRetryDialog } from '@/components/post-login-retry-dialog';
import { LinkButton } from '@/components/ui';

import Link from 'next/link';
import { startTaskWithAttachmentConfirmation } from '@/lib/start-task';
import { ragUsageStyle } from '@/lib/rag-usage';
import { showsToolUsage } from '@/lib/call-log-cells';
import { keepEqual, keepUnchangedRows } from '@/lib/keep-unchanged';
import { useParams } from 'next/navigation';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormSchema } from '@haive/shared';
// Import the pure timing helper from its dedicated subpath, NOT the package
// barrel — the barrel pulls server-only utils (ioredis -> dns) that break the
// browser bundle. timing.ts has no imports, so this subpath is browser-safe.
import { computeStepContribution, computeTaskTiming } from '@haive/shared/timing';
import { CLAIM_NEW_OVERLAP_EVENT } from '@haive/shared/task-claim-paths';
import { TaskTestsTimeCell } from '@/components/task-tests-time-cell';
import {
  api,
  getPlanOverview,
  postUserActive,
  type CliProvider,
  type CliProviderRestriction,
  type CliProvidersResponse,
  type CliProviderName,
  type EnvDepPreset,
  type ExecutionPath,
  type RagQueryEntry,
  type StepAction,
  type StepActionResponse,
  type StopActivityResult,
  type ApiError,
  type Task,
  type TaskAction,
  type TaskStatus,
  type TaskStep,
  type StepStatus,
  type UpcomingCliStep,
  type UsageWindowSnapshot,
} from '@/lib/api-client';
import { Badge, Button, Card, Input } from '@/components/ui';
import { CliPickerGrid } from '@/components/cli-picker-grid';
import { ActionMenu } from '@/components/action-menu';
import {
  DdevRebuildDialog,
  canRebuildDdev,
  type DdevRecovery,
} from '@/components/ddev-rebuild-dialog';
import { StepPortView } from '@/components/step-port-view';
import { TaskHistoryBell, TaskHistoryPanel, useTaskHistory } from '@/components/task-history';
import { activityEventLabel, activityEvents } from '@/lib/activity-events';
import {
  emptyActivityPages,
  mergeEventPage,
  nextEventRequest,
  olderQuery,
  refreshQuery,
  type TaskVisit,
  type EventPage,
} from '@/lib/activity-pages';
import {
  ArrowLeft,
  Ban,
  CheckCircle2,
  CircleAlert,
  CircleDot,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Route,
  Square,
  FolderGit2,
} from 'lucide-react';
import { StepRagStatsToggle } from '@/components/step-rag-stats-toggle';
import { useCliLogin } from '@/lib/use-cli-login';
import { useActiveTime } from '@/lib/active-time/use-active-time';
import {
  isAwaitingFormInput,
  nextFormPark,
  shouldClearSubmitting,
  submitErrorFor,
} from '@/lib/submit-state';
import { formatDuration, formatHoursMinutes } from '@/lib/format-duration';
import { isAfterFrontier, isBeforeFrontier, type StepOrderKey } from '@/lib/step-order';
import {
  deadBanner,
  failureBanner,
  rejectedReplyBanner,
  taskRepositoryDeleted,
  isTaskDead,
  modelIdentityBanner,
  moduleStopBanner,
  parkBanner,
  showsStepUsageStamp,
  stepDisplayText,
  stepOutputText,
  stepRagStatsState,
  type DeadStepRow,
  type TaskStopRow,
} from '@/lib/step-banners';
import {
  budgetResumeNotice,
  noStepsMessage,
  notStartedBanner,
  pausedByLabel,
  pausedResumeHint,
  taskBadgeKind,
  taskCanStop,
  taskClockEndMs,
  taskMenuKeys,
  taskNotStarted,
  taskStoppedAt,
  stopResultNotice,
  sandboxKillNotice,
} from '@/lib/task-state';
import { TaskBudgetPanel } from '@/components/task-budget';
import type { TaskBudget } from '@/lib/api-client';
import { useBrowserDirectAccess, useGlobalPause } from '@/lib/use-global-pause';
import {
  defaultRetryTimeoutMinutes,
  parseRetryTimeoutMinutes,
  RETRY_TIMEOUT_MAX_MINUTES,
  RETRY_TIMEOUT_MIN_MINUTES,
} from '@/lib/retry-timeout';
import {
  formatOutputTokens,
  formatTokens,
  formatTokensAtLeast,
  fullTokens,
} from '@/lib/format-tokens';
import { sumStepOutputTokens } from '@/lib/step-output-tokens';
import { formatTps } from '@/lib/format-throughput';
import { CLI_USAGE_LABEL } from '@/lib/usage-format';
import {
  UsageFaultChip,
  UsagePendingChip,
  UsageReconnectAction,
} from '@/components/usage-reconnect-action';
import { resolveUsageChipState } from '@/lib/usage-chip-state';
import { stepCliProviderIds } from '@/lib/step-cli-providers';
import { resolveStepPanels, type PanelContext, type UiPanelSpec } from '@/lib/step-panels';
import { promptStepReply } from '@/lib/prompt-step-output';
import { selectMetersForProviderIds, type StripMeter } from '@/components/usage-strip-select';
import {
  UsageBars,
  usageRemainingColor,
  usageTooltip,
  usageWindowsOf,
} from '@/components/usage-meter';
import {
  FormRenderer,
  InfoSections,
  StatusSummary,
  type FormValues,
} from '@/components/form-renderer';
import { MarkdownView } from '@/components/markdown/markdown-view';
import { InlineMarkdown } from '@/components/markdown/inline-markdown';
import { TaskLeftMergeBanner } from '@/components/task-left-merge-banner';
import { PersistedDetails } from '@/components/persisted-details';
import { SlotWaitBadge } from '@/components/slot-wait-badge';
import { toolingEventContextSchema } from '@haive/shared/tooling-context';
import { ClaimNewOverlapNote, TaskClaims } from '@/components/tasks/task-claims';
import { TaskIntegrations } from '@/components/integrations/task-integrations';
import { TaskToolUsagePanel } from '@/components/task-tool-usage-table';
import {
  describeCostSource,
  formatCost,
  USD_DISPLAY,
  type CostDisplay,
  type CostSource,
} from '@/lib/format-cost';
import { formatVoteScore, TaskVote, voteToneClass } from '@/components/task-vote';
import { PostgresTestButton, OllamaTestButton } from '@/components/connection-tester';
import { EditorTab } from '@/components/editor/editor-tab';
import { AttachmentsPanel } from '@/components/attachments/attachments-panel';
import { attachmentUnavailableNote } from '@/lib/attachment-availability';
import { CommitDiffViewer } from '@/components/commit-diff-viewer';
import { PrStatusPanel } from '@/components/PrStatusPanel';
import { StepTerminal } from '@/components/terminal/StepTerminal';
import { BrowserVncPanel } from '@/components/terminal/BrowserVncPanel';
import { ScreenshotGallery } from '@/components/browser/screenshot-gallery';
import { BrowserDirectPanel } from '@/components/terminal/BrowserDirectPanel';
import { DatabaseAccessPanel } from '@/components/terminal/DatabaseAccessPanel';
import { InteractiveShell, ShellUnavailable } from '@/components/terminal/InteractiveShell';
import { waitForTerminalProviders } from '@/lib/terminal-provider-refresh';
import {
  autoScrollTerminalsEnabled,
  scrollToNewestActiveTerminal,
} from '@/lib/terminal-autoscroll';
import { usePageTitle } from '@/lib/use-page-title';
import { orderingConflictTaskId } from '@/lib/plan-ordering';
import { taskOrigin, taskTitleOrigin, rememberTaskOrigin } from '@/lib/task-origin';
import { taskUsesWorktree } from '@/lib/task-worktree';
import { taskTypeLabel } from '@/lib/task-type-label';
import { usePersistedToggle } from '@/lib/use-persisted-toggle';
import { refreshUsageWindow, useUsageWindow } from '@/lib/use-usage-window';

/** Pick the live-browser surface for a step: the URL info box when the user chose
 *  `direct` (test in your own browser) mode, else the in-app VNC panel when the
 *  in-container headed browser is up, else nothing. */
/** The browser tester's screenshot evidence, when the step recorded a manifest.
 *  08a writes the pointer to its apply output (`step.output`); gate 2 re-derives it in
 *  detect (`step.detectOutput`), because 08a's output column is not durable. Renders
 *  nothing without a pointer — a task whose tester took no shots shows no gallery. */
/** What to tell the user for each provider-fatal reason, and what to do about it.
 *
 *  A table rather than a ternary because the two halves do not correlate: `auth` and
 *  `content_filter` both used to fall through to "returned a server error (temporarily
 *  unavailable) ... retry once the provider recovers", which sends the user to WAIT for the one
 *  thing waiting cannot fix. A filter refused this prompt and a rejected credential needs a
 *  sign-in; neither heals on its own. Keyed on the reason so a new member is a type error here
 *  rather than silently inheriting the outage wording. */
const PROVIDER_UNAVAILABLE_COPY: Record<
  'rate_limit' | 'auth' | 'server_error' | 'content_filter',
  { headline: string; remedy: string }
> = {
  rate_limit: {
    headline: 'is rate-limited or out of quota',
    remedy:
      'This is a provider outage, not a problem with your code or this task. Retry once the provider recovers.',
  },
  server_error: {
    headline: 'returned a server error (temporarily unavailable)',
    remedy:
      'This is a provider outage, not a problem with your code or this task. Retry once the provider recovers.',
  },
  auth: {
    headline: 'rejected the credentials',
    remedy:
      'Waiting will not fix this. Sign the provider in again from the CLI settings, then retry the step.',
  },
  content_filter: {
    headline: 'refused this prompt with its own content filter',
    remedy:
      'Not an outage — the provider refused this request rather than being unavailable, so waiting changes nothing. Retry the step on a different CLI provider.',
  },
};

function screenshotGallery(
  step: { id: string; detectOutput: unknown; output: unknown },
  taskId: string,
  source: 'output' | 'detect',
) {
  const bag = (source === 'output' ? step.output : step.detectOutput) as {
    screenshotsArtifactPath?: string | null;
  } | null;
  if (!bag?.screenshotsArtifactPath) return null;
  return (
    <ScreenshotGallery
      taskId={taskId}
      artifactPath={bag.screenshotsArtifactPath}
      persistId={step.id}
    />
  );
}

// Detect output persists while a form is open. An unknown setting keeps
// the selected panel until the first system-state poll resolves.
function useBrowserView(direct: boolean, vnc: boolean) {
  const enabled = useBrowserDirectAccess();
  // A gate with browser testing skipped has no VNC surface to offer.
  if (direct && (enabled !== false || !vnc)) return 'direct';
  return vnc ? 'vnc' : null;
}

function LiveBrowserPanel({
  step,
  taskId,
  opts,
}: {
  step: { id: string; detectOutput: unknown };
  taskId: string;
  opts: { autoCollapse: boolean; title?: string; splitTerminal?: boolean };
}) {
  const det = step.detectOutput as {
    liveBrowser?: { available?: boolean; appUrl?: string | null; mailpitUrl?: string | null };
    directChosen?: boolean;
    directAccess?: boolean;
    dbAccess?: boolean;
  } | null;
  // The browser surface (own-browser URL box OR in-app VNC) and the DB connection box are
  // independent: a task may want neither, either, or both. Render them as siblings.
  const direct = det?.directChosen ?? det?.directAccess ?? false;
  const view = useBrowserView(direct, !!det?.liveBrowser?.available);
  const browser =
    view === 'direct' ? (
      <BrowserDirectPanel
        taskId={taskId}
        title={opts.title}
        autoCollapse={opts.autoCollapse}
        persistId={step.id}
      />
    ) : view === 'vnc' ? (
      <BrowserVncPanel
        taskId={taskId}
        title={opts.title}
        autoCollapse={opts.autoCollapse}
        persistId={step.id}
        // A direct form can retain the old published ports after switching to VNC.
        appUrl={direct ? null : det?.liveBrowser?.appUrl}
        mailpitUrl={direct ? null : det?.liveBrowser?.mailpitUrl}
        mailpitAvailable={!!det?.liveBrowser?.mailpitUrl}
        // Split view (browser beside the agent's prose) is offered only where an agent is
        // driving this browser — the browser-testing step. At gate 2 or in run_app the
        // browser is the user's to click, so there is no run to watch.
        terminalStepRowId={opts.splitTerminal ? step.id : undefined}
      />
    ) : null;
  const dbPanel = det?.dbAccess ? (
    <DatabaseAccessPanel taskId={taskId} autoCollapse={opts.autoCollapse} persistId={step.id} />
  ) : null;
  if (!browser && !dbPanel) return null;
  return (
    <>
      {browser}
      {dbPanel}
    </>
  );
}

function renderStepPanels(
  specs: UiPanelSpec[],
  step: { id: string; detectOutput: unknown; output: unknown },
  taskId: string,
  taskEnded: boolean,
) {
  const seen = new Map<string, number>();
  return specs.map((spec) => {
    const n = seen.get(spec.kind) ?? 0;
    seen.set(spec.kind, n + 1);
    return (
      <Fragment key={`${spec.kind}-${n}`}>
        {renderStepPanel(spec, step, taskId, taskEnded)}
      </Fragment>
    );
  });
}

function renderStepPanel(
  spec: UiPanelSpec,
  step: { id: string; detectOutput: unknown; output: unknown },
  taskId: string,
  taskEnded: boolean,
) {
  switch (spec.kind) {
    case 'liveBrowser':
      return (
        <LiveBrowserPanel
          step={step}
          taskId={taskId}
          opts={{
            autoCollapse: taskEnded,
            ...(spec.title !== undefined ? { title: spec.title } : {}),
            ...(spec.splitTerminal ? { splitTerminal: true } : {}),
          }}
        />
      );
    case 'screenshots':
      return screenshotGallery(step, taskId, spec.from);
    case 'runAppReady':
      return <RunAppReadyPanels step={step} taskId={taskId} autoCollapse={taskEnded} />;
    case 'artifactDiff': {
      const artifactPath = (
        step.detectOutput as Record<string, string | null | undefined> | null
      )?.[spec.key];
      return artifactPath ? <CommitDiffViewer taskId={taskId} artifactPath={artifactPath} /> : null;
    }
    case 'fixerNotice':
      return (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
          The browser test found issues — fixing them in the code now. The live browser is paused;
          follow the fix in the terminal above.
        </div>
      );
  }
}

/* A parked 99-run-app-ready keeps its detect output. Follow the same switch as the
 * direct panel, letting the VNC bridge recover the app on its current ports. */
function RunAppReadyPanels({
  step,
  taskId,
  autoCollapse,
}: {
  step: { id: string; detectOutput: unknown };
  taskId: string;
  autoCollapse: boolean;
}) {
  const det = step.detectOutput as {
    mode?: string;
    runtimeFailed?: boolean;
    appUrl?: string | null;
    liveBrowser?: { available?: boolean; appUrl?: string | null; mailpitUrl?: string | null };
    directChosen?: boolean;
    directAccess?: boolean;
    dbAccess?: boolean;
    diffArtifactPath?: string | null;
  } | null;
  // The bridge can retry a failed ensure. Older direct forms also stored
  // 'none' on failure and omitted liveBrowser even for a running app.
  const failed = det?.runtimeFailed ?? (det?.mode === 'none' && det.directAccess);
  const nothingRunnable = det?.mode === 'none' && !failed;
  const direct = (det?.directChosen ?? det?.directAccess ?? false) && !nothingRunnable;
  const view = useBrowserView(
    direct,
    det?.liveBrowser?.available ?? (!!failed || (direct && det?.mode !== 'host')),
  );

  return (
    <div className="flex flex-col gap-3">
      {nothingRunnable && (
        <div className="rounded-md border border-amber-700/60 bg-amber-950/30 px-3 py-2 text-sm text-amber-200">
          <p className="font-medium">No runnable runtime detected</p>
          <p className="mt-1 text-xs text-amber-200/80">
            This project has nothing to run — no DDEV config and no dev script or Dockerfile. Pick
            DDEV in the dependency step (Haive builds a .ddev config from the detected versions) or
            add a dev script / Dockerfile, then retry the runtime step. You can also just finish to
            tear everything down.
          </p>
        </div>
      )}
      {view === 'vnc' && (
        <BrowserVncPanel
          taskId={taskId}
          title="In-app browser (VNC)"
          autoCollapse={autoCollapse}
          persistId={`${step.id}-vnc`}
          appUrl={direct ? null : (det?.liveBrowser?.appUrl ?? det?.appUrl)}
          mailpitUrl={direct ? null : det?.liveBrowser?.mailpitUrl}
          mailpitAvailable={!!det?.liveBrowser?.mailpitUrl}
        />
      )}
      {view === 'direct' && (
        <BrowserDirectPanel
          taskId={taskId}
          title="Open in your own browser"
          autoCollapse={autoCollapse}
          persistId={`${step.id}-direct`}
        />
      )}
      {det?.dbAccess && (
        <DatabaseAccessPanel
          taskId={taskId}
          title="Connect to the database"
          autoCollapse={autoCollapse}
          persistId={`${step.id}-db`}
        />
      )}
      {det?.diffArtifactPath && (
        <CommitDiffViewer taskId={taskId} artifactPath={det.diffArtifactPath} />
      )}
    </div>
  );
}

type BadgeVariant = 'default' | 'success' | 'warning' | 'error';

function taskStatusVariant(status: TaskStatus): BadgeVariant {
  switch (status) {
    case 'completed':
      return 'success';
    case 'failed':
    case 'cancelled':
      return 'error';
    case 'waiting_user':
    case 'waiting_pr':
      return 'warning';
    default:
      return 'default';
  }
}

const EXECUTION_PATH_LABELS: Record<ExecutionPath, string> = {
  quick_bugfix: 'Quick bugfix',
  plan_tasklist: 'Plan + tasklist',
  full_workflow: 'Full workflow',
};

/** Chip colour per path: lighter path = greener (fast), full = neutral. Returns
 *  the Badge component's variant union (which includes 'info', unlike the local
 *  BadgeVariant alias used by the status helpers). */
function executionPathVariant(path: ExecutionPath): 'success' | 'info' | 'default' {
  switch (path) {
    case 'quick_bugfix':
      return 'success';
    case 'plan_tasklist':
      return 'info';
    default:
      return 'default';
  }
}

/** Pace colour for effort-vs-estimate: <=100% on/under budget (emerald), <=105%
 *  slightly over (amber), else over (rose). Shared by the header indicator and
 *  the footer verdict card. */
function paceColorClass(pct: number): string {
  if (pct <= 100) return 'text-emerald-300';
  if (pct <= 105) return 'text-amber-300';
  return 'text-rose-300';
}

/** Effort (agent work + your active time) in ms, applying the live user-active
 *  override to the current gate step so it ticks each second — mirrors the
 *  footer's effort so the header indicator and the verdict card agree. */
function liveEffortMs(
  steps: TaskStep[],
  userActive: { activeStepId: string | null; displayMs: number },
  endMs: number,
): number {
  const liveSteps = userActive.activeStepId
    ? steps.map((s) =>
        s.id === userActive.activeStepId ? { ...s, userActiveMs: userActive.displayMs } : s,
      )
    : steps;
  const { workMs, userActiveMs } = computeTaskTiming(liveSteps, endMs);
  return workMs + userActiveMs;
}

function stepStatusVariant(status: StepStatus): BadgeVariant {
  switch (status) {
    case 'done':
      return 'success';
    case 'failed':
      return 'error';
    case 'waiting_form':
    case 'waiting_cli':
      return 'warning';
    default:
      return 'default';
  }
}

/** Compact "in-place loop pass" badge text for a step that loops without a rejection
 *  round (spec-quality review/correct, learning). Multi-CLI alternating steps count one
 *  user-facing round per N passes (N = role count); single-pass loops show raw iterations.
 *  Callers guard on iterationCount > 0. */
function iterationBadgeLabel(step: Pick<TaskStep, 'iterationCount' | 'cliRoles'>): string {
  const loopPassesPerRound = step.cliRoles?.length ?? 1;
  return loopPassesPerRound > 1
    ? `round ×${Math.ceil(step.iterationCount / loopPassesPerRound)}`
    : `iter ×${step.iterationCount}`;
}

/* --- Failed-step recovery. The header Retry and the failed step's own card must offer the
   SAME primary action: the header used to hardcode `retry`, which resets a multi-pass step's
   iterations to 0 and nulls its output (api routes/tasks/steps.ts, the `retry` branch), so it
   threw away passes the card's Resume button would have kept. Derive both from here. --- */

const BIZ_REQ_DRAFT_STEP_ID = '03b-business-requirements';
const BIZ_REQ_REVIEW_STEP_ID = '03c-business-requirements-review';

const BIZ_REQ_RERUN_TITLE =
  'Reset and re-run the business-requirements step with your rejection feedback pre-filled, so the agent re-drafts addressing it. Retrying THIS step would only re-review the same draft.';
const RESUME_TITLE =
  'Continue from where this step failed, keeping saved replies and completed passes. Missing replies and failed passes re-run with the selected CLI; pick a different one above first if needed.';
const RETRY_TITLE = 'Reset this step and re-run it (downstream steps will also reset)';

/** A failed step that can resume from the pass that failed instead of resetting to pass 0.
 *  iterationCount > 0 means there are completed passes to keep; a loop step (cliRoles) that
 *  failed on its FIRST pass keeps nothing but is still resumable — resume re-dispatches that
 *  pass with the newly-picked CLI, which is the whole point when one ran out of credits. */
function isResumableStep(
  step: Pick<TaskStep, 'status' | 'iterationCount' | 'cliRoles' | 'agentCounts'>,
): boolean {
  // Fan-out steps first, and deliberately NOT gated on status === 'failed': a step whose
  // concurrent terminals include a dead one DEGRADES to `done` (the agent failed, not the
  // code), which is exactly the state that needs "re-run just that terminal". Gating on
  // 'failed' is why the button never appeared on 08c.
  //
  // Gated on inFlight instead, the structural proof the fan-out has SETTLED. A dead terminal
  // beside live siblings is a run still in progress, not a finished one with something to
  // redo: resuming there kills every sibling's sandbox (the endpoint's liveInCascade reads
  // this step's own waiting_cli) and loses their verdicts, while the label counts the settled
  // subset as the whole fan-out — observed as "keep 8 of 9 terminals" on a 13-wide 08c with 4
  // still running. Once inFlight is 0, done + failed IS the fan-out, so the label is correct
  // as written. Stop / Stop & retry stay available meanwhile.
  const settled = (step.agentCounts?.inFlight ?? 0) === 0;
  if ((step.agentCounts?.failed ?? 0) > 0) return settled;
  if ((step.agentCounts?.done ?? 0) > 0) return settled && step.status === 'failed';
  return step.status === 'failed' && (step.iterationCount > 0 || (step.cliRoles?.length ?? 0) > 0);
}

function resumesSavedReplies(step: Pick<TaskStep, 'iterationCount' | 'agentCounts'>): boolean {
  return (step.agentCounts?.done ?? 0) > 0 && step.iterationCount <= 0;
}

function resumeButtonLabel(step: Pick<TaskStep, 'iterationCount' | 'agentCounts'>): string {
  const failed = step.agentCounts?.failed ?? 0;
  if (failed > 0) {
    const kept = step.agentCounts?.done ?? 0;
    return kept > 0
      ? `Resume (keep ${kept} of ${kept + failed} terminals)`
      : `Re-run ${failed} failed terminal${failed === 1 ? '' : 's'}`;
  }
  if (resumesSavedReplies(step)) return 'Resume (apply saved replies)';
  return step.iterationCount > 0
    ? `Resume (keep ${step.iterationCount} pass${step.iterationCount === 1 ? '' : 'es'})`
    : 'Resume (new CLI)';
}

/** The recovery the failed step's own card offers as its PRIMARY (non-secondary) button, so
 *  the header Retry never does something more destructive than the button sitting next to the
 *  step. Same precedence as the card's button order: the business-requirements review re-runs
 *  the DRAFT step (re-reviewing the same rejected draft only fails again), then resume, then a
 *  plain retry. */
function primaryRecovery(
  failedStep: TaskStep,
  steps: TaskStep[],
  frontier: StepOrderKey | null,
): { step: TaskStep; action: StepAction; label: string; title: string } {
  if (failedStep.stepId === BIZ_REQ_REVIEW_STEP_ID) {
    const draft = steps.findLast((s) => s.stepId === BIZ_REQ_DRAFT_STEP_ID);
    if (draft)
      return {
        step: draft,
        action: 'retry',
        label: 'Re-run business requirements',
        title: BIZ_REQ_RERUN_TITLE,
      };
  }
  // Like the card, never resume a step the run has moved past. An active or parked
  // step can put the frontier beyond even the latest failed row.
  const isPast = frontier != null && isBeforeFrontier(failedStep, frontier);
  if (!isPast && isResumableStep(failedStep))
    return {
      step: failedStep,
      action: 'resume',
      label: resumeButtonLabel(failedStep),
      title: RESUME_TITLE,
    };
  return { step: failedStep, action: 'retry', label: 'Retry', title: RETRY_TITLE };
}

type Tab =
  | 'integrations'
  | 'steps'
  | 'clis'
  | 'editor'
  | 'terminal'
  | 'activity'
  | 'attachments'
  | ModuleTaskTabKey;

// Mirrors @haive/api TaskProviderUsage (kept local per the barrel-avoidance rule).
interface TaskProviderUsage {
  provider: string;
  /** 'metered' | 'subscription' | 'local' | 'estimate' — costUsd is real only for metered. */
  costBasis: string;
  invocations: number;
  inputTokens: number;
  outputTokens: number | null;
  outputUnknownRuns: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  /** What these invocations WOULD have cost at list API rates, for the ones not billed
   *  per token (a subscription or flat plan). Informational — never real money, never
   *  added to costUsd. */
  notionalCostUsd: number;
  /** Where the dollars came from, so the number can be labelled rather than guessed at. */
  costSource: CostSource;
  /** Invocations with tokens but no usable rate — excluded from costUsd, shown so a low
   *  total is explained rather than silently understated. */
  unpricedInvocations: number;
  unknownTierCount?: number;
  unknownTierCosts?: { id: string; modelKey: string | null; lowUsd?: number; highUsd?: number }[];
}

interface LinkedTask {
  id: string;
  title: string;
  status: TaskStatus;
  createdAt?: string;
}

interface TaskDetailResponse {
  pendingRestore?:
    | (DdevRecovery & {
        obligationId: string;
        canResolve: boolean;
        stepRowId: string | null;
        refusal?: { reason: string; message: string };
      })
    | null;
  budget?: TaskBudget | null;
  warnings?: import('@/lib/derived-diagnostics').DerivedTaskWarning[];
  testChecks?: ReturnType<typeof import('@haive/shared/stats').summarizeTestChecks>;
  task: Task;
  /** The steps the worker could not resolve; null while the task is alive. */
  dead?: { at: string; steps: DeadStepRow[] } | null;
  /** Why an administrator stopped the task; null unless it is failed and that stop explains it. */
  stop?: TaskStopRow | null;
  steps: TaskStep[];
  /** CLI steps with no row yet — the CLIs tab's content. Absent on an older server. */
  upcomingCliSteps?: UpcomingCliStep[];
  providerBreakdown: TaskProviderUsage[];
  /** Custom tool and integration calls logged for the task. Absent on an older server. */
  loggedCallCount?: number;
  /** Those of them still running. Absent on an older server. */
  runningCallCount?: number;
  /** Digest of the CLI runs of the task whose result has landed. Absent on an older server. */
  finishedRunsRevision?: string;
  /** Currency + dated FX rate the server resolved for THIS task, so costs render the
   *  same on every later view. Absent on an older server: fall back to USD. */
  costDisplay?: CostDisplay | null;
  /** The completed task this one belongs to (bug fixes only; null otherwise). */
  parentTask?: LinkedTask | null;
  /** Tasks that link to this one as their parent (its linked bug fixes). */
  childTasks?: LinkedTask[];
}

/**
 * Optimistic mirror of PATCH /tasks/:id/steps/:stepId/cli-provider applied to one step
 * row. The CLI/effort dropdowns are controlled on server state, so without this the
 * select visibly reverts to the previous CLI for the whole PATCH+reload round-trip and
 * then flips — which reads as the dropdown changing itself.
 *
 * Mirrors the server rule that a CLI-only change (effortLevel omitted) CLEARS the stored
 * effort, so the effort select falls back to the new CLI's default rather than briefly
 * showing a level the new CLI may not even expose.
 *
 * `role` is a cliRole id or a miningSeat id — both live in the same (task, step, role)
 * table server-side, so the cliRoles list decides which map it belongs to here.
 */
/** The preference fields applyCliPreference rewrites. Both a real step row and an
 *  upcoming (row-less) CLI step carry them, and both lists paint the same optimistic
 *  update, so the helper is generic over the shape rather than tied to TaskStep. */
type CliPreferenceFields = Pick<
  TaskStep,
  | 'preferredCliProviderId'
  | 'roundCliUnavailable'
  | 'preferredEffortLevel'
  | 'cliRoles'
  | 'cliRoleProviders'
  | 'cliRoleEfforts'
  | 'miningSeatProviders'
  | 'miningSeatEfforts'
>;

function applyCliPreference<T extends CliPreferenceFields>(
  step: T,
  cliProviderId: string | null,
  role: string | undefined,
  effortLevel: string | undefined,
): T {
  const effort = effortLevel ?? null;
  if (!role) {
    return {
      ...step,
      preferredCliProviderId: cliProviderId,
      preferredEffortLevel: effort,
      roundCliUnavailable: undefined,
    };
  }
  if (step.cliRoles?.some((r) => r.id === role)) {
    return {
      ...step,
      cliRoleProviders: { ...step.cliRoleProviders, [role]: cliProviderId },
      cliRoleEfforts: { ...step.cliRoleEfforts, [role]: effort },
    };
  }
  return {
    ...step,
    miningSeatProviders: { ...step.miningSeatProviders, [role]: cliProviderId },
    miningSeatEfforts: { ...step.miningSeatEfforts, [role]: effort },
  };
}

/** How much of a task description renders before the reader asks for the rest. Pasted
 *  issues and specs are common, and the whole body above the step list buries the task's
 *  actual state under a wall of text. */
const DESCRIPTION_PREVIEW_CHARS = 280;

function TaskDescription({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  // Null when the whole description already fits — that is also what hides the toggle.
  // The cut backs up to the last space so the preview never ends mid-word; the 0.6 floor
  // keeps a spaceless description (one long URL or path) from collapsing to almost nothing.
  const preview = useMemo(() => {
    if (text.length <= DESCRIPTION_PREVIEW_CHARS) return null;
    const cut = text.slice(0, DESCRIPTION_PREVIEW_CHARS);
    const space = cut.lastIndexOf(' ');
    return `${(space > DESCRIPTION_PREVIEW_CHARS * 0.6 ? cut.slice(0, space) : cut).trimEnd()}\u2026`;
  }, [text]);

  return (
    <p className="text-sm text-neutral-400">
      {preview && !expanded ? preview : text}
      {preview && (
        // ml-1, not a {' '} literal: prettier strips the JSX space expression.
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="ml-1 text-xs text-indigo-400 underline"
        >
          {expanded ? 'compact' : 'expand'}
        </button>
      )}
    </p>
  );
}

function DeadTaskBanner({ text }: { text: string }) {
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-md border border-red-900 bg-red-950/40 px-4 py-3 text-red-300"
    >
      <CircleAlert className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
      <InlineMarkdown className="min-w-0 text-sm [overflow-wrap:anywhere]" body={text} />
    </div>
  );
}

export default function TaskDetailPage() {
  const globalPaused = useGlobalPause();
  const params = useParams<{ id: string }>();
  const id = params.id;
  // Route changes and overlapping polls must not restore an older task/status.
  const taskReadScope = useRef({ id, applied: 0 });
  if (taskReadScope.current.id !== id) taskReadScope.current = { id, applied: 0 };
  const taskReadSequence = useRef(0);

  const [task, setTask] = useState<(Task & { budget?: TaskBudget | null }) | null>(null);
  const [costDisplay, setCostDisplay] = useState<CostDisplay>(USD_DISPLAY);
  const [providerBreakdown, setProviderBreakdown] = useState<TaskProviderUsage[]>([]);
  const [derivedWarnings, setDerivedWarnings] = useState<TaskDetailResponse['warnings']>();
  const [testChecks, setTestChecks] = useState<TaskDetailResponse['testChecks']>();
  const [loggedCallCount, setLoggedCallCount] = useState(0);
  const [runningCallCount, setRunningCallCount] = useState(0);
  const [pendingRestore, setPendingRestore] = useState<TaskDetailResponse['pendingRestore']>();
  const [resolveObligation, setResolveObligation] = useState<string | null>(null);
  const [rebuildDdevOpen, setRebuildDdevOpen] = useState(false);
  const [rebuildDdevNotice, setRebuildDdevNotice] = useState<string | null>(null);
  const currentTaskId = useRef(id);
  currentTaskId.current = id;
  const [finishedRunsRevision, setFinishedRunsRevision] = useState('');
  const [parentTask, setParentTask] = useState<LinkedTask | null>(null);
  const [childTasks, setChildTasks] = useState<LinkedTask[]>([]);
  const [promotedDraftCount, setPromotedDraftCount] = useState(0);
  const [planNodeCount, setPlanNodeCount] = useState(0);
  usePageTitle(task ? task.title : 'Task');
  const [steps, setSteps] = useState<TaskStep[]>([]);
  // A rebuild notice describes this task/attempt state, not every later poll.
  // Ignore display copy and object identity so unchanged polling keeps it visible.
  const rebuildDdevState = JSON.stringify([
    task?.status,
    task?.currentStepId,
    steps.map((s) => [
      s.id,
      s.status,
      s.runSeq,
      s.round,
      s.startedAt,
      s.endedAt,
      s.waitingStartedAt,
    ]),
  ]);
  useEffect(() => setRebuildDdevNotice(null), [id, rebuildDdevState]);
  const [deadSteps, setDeadSteps] = useState<DeadStepRow[]>([]);
  const [stop, setStop] = useState<TaskStopRow | null>(null);
  const history = useTaskHistory(id, steps);
  const [historyStepToFocus, setHistoryStepToFocus] = useState<string | null>(null);
  const [upcomingCliSteps, setUpcomingCliSteps] = useState<UpcomingCliStep[]>([]);
  const [activity, setActivity] = useState(() => emptyActivityPages(taskReadScope.current));
  // The drain loop reads the latest merged state without waiting for a render.
  const activityRef = useRef(activity);
  if (activityRef.current.visit !== taskReadScope.current) {
    activityRef.current = emptyActivityPages(taskReadScope.current);
  }
  if (activity.visit !== taskReadScope.current) setActivity(activityRef.current);
  const visibleActivityEvents = activityEvents(activity.events);
  const firstEventLoads = useRef(new Set<TaskVisit>());
  const [loadingOlderFor, setLoadingOlderFor] = useState<TaskVisit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [autoContinueBusy, setAutoContinueBusy] = useState(false);
  const [summaryCliBusy, setSummaryCliBusy] = useState(false);
  const [summaryCliError, setSummaryCliError] = useState<string | null>(null);
  const [selectedTab, setTab] = useState<Tab>('steps');
  const { modules } = useModules();
  const taskTabs = moduleTaskTabs(task, modules, id, moduleTaskTabLoaders);
  const selectedModuleTab = taskTabs.find((item) => item.key === selectedTab);
  // Gate this render, before the effect resets selection: a route switch may still hold task A.
  const tab = selectedTab.startsWith('module:') && !selectedModuleTab ? 'steps' : selectedTab;
  useEffect(() => {
    if (tab !== selectedTab) setTab('steps');
  }, [tab, selectedTab]);
  const [submittingRowId, setSubmittingRowId] = useState<string | null>(null);
  // The step's park stamp when its answer was sent (see shouldClearSubmitting).
  const submittedPark = useRef<string | null>(null);
  const [submitError, setSubmitError] = useState<{ stepRowId: string; message: string } | null>(
    null,
  );
  const [actionError, setActionErrorMessage] = useState<string | null>(null);
  const [actionBlockerId, setActionBlockerId] = useState<string | null>(null);
  function setActionError(message: string | null) {
    setActionBlockerId(null);
    setActionErrorMessage(message);
  }
  // A step action refused by an open ordering pass also names the blocking task in the banner.
  function showOrderingBlocker(err: unknown) {
    const blocker = orderingConflictTaskId(err);
    if (!blocker) return;
    setActionErrorMessage((err as Error).message);
    setActionBlockerId(blocker);
  }
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const [stepActionBusy, setStepActionBusy] = useState<string | null>(null);
  const [stepActionError, setStepActionError] = useState<{
    stepId: string;
    message: string;
  } | null>(null);
  const [providers, setProviders] = useState<CliProvider[]>([]);
  const [terminalPick, setTerminalPick] = useState<{ taskId: string; providerId: string } | null>(
    null,
  );
  const selectTerminalProvider = useCallback(
    (providerId: string) => setTerminalPick({ taskId: id, providerId }),
    [id],
  );
  const [defaultCliProviderId, setDefaultCliProviderId] = useState<string | null>(null);
  const [stepProviderBusy, setStepProviderBusy] = useState<string | null>(null);
  const [stepProviderError, setStepProviderError] = useState<{
    stepId: string;
    message: string;
  } | null>(null);
  // What the step cards call. Refilled on every render; see stepCardPropsEqual.
  const cardActionsRef = useRef<{
    submitStep: typeof submitStep;
    runStepAction: typeof runStepAction;
    retryStepById: (stepId: string) => Promise<void>;
    stopActiveCli: typeof stopActiveCli;
    openCliLoginForStep: typeof openCliLoginForStep;
    changeStepProvider: typeof changeStepProvider;
    toggleAutoContinue: typeof toggleAutoContinue;
  } | null>(null);
  const stepsContainerRef = useRef<HTMLDivElement>(null);
  // Composite "what we last scrolled for" = `${activeStepId}|head|term`. Tracks
  // both the active step AND whether its terminal had appeared, so the scroll
  // re-runs when the terminal mounts (not only when the active step changes).
  const prevScrollKeyRef = useRef<string | null>(null);
  const scrollTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  // One-shot guard: the very first auto-scroll after the page loads is allowed
  // even when the active step is off-screen (brings it into view). Every scroll
  // after that is gated on the active step being in view, so the page never
  // yanks a user who scrolled away to re-read an earlier step. Reset on task id
  // change (the route component can persist across :id changes).
  const didInitialScrollRef = useRef(false);
  // The active step's run_seq on the previous render. A loop re-entry (gate revise or
  // fix loop_back) makes the active step jump BACKWARD to a lower run_seq; forward flow
  // only ever increases it. Used to force the follow-scroll on a backward jump. Keyed on
  // run_seq (the true run order) NOT step_index — a static per-workflow-type offset that
  // is not run-monotonic when step families interleave (env-replicate prelude in a
  // workflow), so a forward advance across families would look like a backward jump.
  const prevActiveRunSeqRef = useRef<number | null>(null);
  // The previously-active step's id, captured null-tick resistant (updated only
  // when an active step exists, so a transient "no active step" tick between
  // steps — e.g. a 0s auto-advancing 06a-db-migrate — doesn't wipe it). Used to
  // tell whether the user is still looking at the just-finished step when the
  // active step advances forward to one that's below the fold.
  const prevActiveIdRef = useRef<string | null>(null);
  // One-shot guard so the scroll-to-bottom-on-completion fires once per
  // completion (reset if the task leaves 'completed', e.g. a retry).
  const completedScrolledRef = useRef(false);
  // The tab shown on the previous render. The steps container is conditionally
  // rendered, so leaving the tab UNMOUNTS it and returning remounts it scrolled
  // to the top — a fresh view, not a continuation of the one the user left.
  const prevTabRef = useRef<Tab>('steps');
  const titleRowRef = useRef<HTMLDivElement>(null);
  const [titleStripVisible, setTitleStripVisible] = useState(false);

  // Show the fixed title strip while the real header is scrolled out of view.
  // Re-derived from the row's live geometry on every scroll, NOT kept in sync by
  // an IntersectionObserver: the observer subscribed to whichever node was mounted
  // when the task first loaded, so anything that swapped that node or dropped a
  // delivery left the strip frozen on the last value it happened to see — and
  // since only the observer could change it back, scrolling did nothing and the
  // header stayed gone until a reload. A geometric read carries no subscription,
  // so a wrong value cannot survive the next scroll. Keyed on task presence, not
  // the task object — the 2s poll replaces the object every tick and would
  // re-attach the listeners each time.
  const hasTask = task !== null;
  useEffect(() => {
    let frame = 0;
    const sync = () => {
      frame = 0;
      const el = titleRowRef.current;
      // No row in the DOM (loading / error branch): nothing has scrolled away.
      setTitleStripVisible(el ? el.getBoundingClientRect().bottom <= 0 : false);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    sync();
    // Capture phase: a scroll inside a nested container never bubbles to window.
    window.addEventListener('scroll', schedule, { capture: true, passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
    };
  }, [hasTask]);

  const reload = useCallback(async () => {
    const request = ++taskReadSequence.current;
    const scope = taskReadScope.current;
    const current = () =>
      scope === taskReadScope.current && scope.id === id && request > scope.applied;
    try {
      const data = await api.get<TaskDetailResponse>(`/tasks/${id}`);
      if (!current()) return;
      scope.applied = request;
      setPendingRestore(data.pendingRestore);
      setDerivedWarnings(data.warnings);
      setTask((prev) => ({
        ...data.task,
        cliProviderRestrictions: keepEqual(
          prev?.cliProviderRestrictions,
          data.task.cliProviderRestrictions,
        ),
        budget: data.budget ?? null,
      }));
      setTestChecks(data.testChecks);
      setSteps((prev) => keepUnchangedRows(prev, data.steps));
      setDeadSteps(data.dead?.steps ?? []);
      setStop(data.stop ?? null);
      setUpcomingCliSteps(data.upcomingCliSteps ?? []);
      setProviderBreakdown(data.providerBreakdown ?? []);
      setLoggedCallCount(data.loggedCallCount ?? 0);
      setRunningCallCount(data.runningCallCount ?? 0);
      setFinishedRunsRevision(data.finishedRunsRevision ?? '');
      setCostDisplay(data.costDisplay ?? USD_DISPLAY);
      setParentTask(data.parentTask ?? null);
      setChildTasks(data.childTasks ?? []);
      // Clear on success: this runs every 2s, so a single blipped poll (api
      // restarting, a token refresh in flight) must not outlive the tick that
      // recovers from it. Without this the first failure stuck forever.
      setError(null);
    } catch (err) {
      if (current()) {
        scope.applied = request;
        setError((err as Error).message ?? 'Failed to load task');
      }
    }
  }, [id]);

  // Data-driven "review promoted drafts" CTA for a completed task: count this task's
  // pending global-KB drafts from a live query, refetched on window focus, so the CTA
  // disappears on its own once they're all activated/deleted — no stale "review" link
  // weeks later when nothing is pending. 0 (and no CTA) when the global KB is off.
  useEffect(() => {
    if (task?.status !== 'completed') {
      setPromotedDraftCount(0);
      return;
    }
    let cancelled = false;
    const fetchCount = async () => {
      try {
        const res = await api.get<{ total: number }>(
          `/global-kb/entries?status=draft&sourceTaskId=${id}&pageSize=1`,
        );
        if (!cancelled) setPromotedDraftCount(res.total ?? 0);
      } catch {
        if (!cancelled) setPromotedDraftCount(0);
      }
    };
    void fetchCount();
    const onFocus = () => void fetchCount();
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
    };
  }, [task?.status, id]);

  // Same shape as the promoted-draft CTA above: a plan task's closing act is on
  // the plan page, so a completed plan task offers a direct link there. Gated on
  // the repo actually HAVING nodes so a deleted/empty plan shows no dead link,
  // and refetched on focus so the banner appears as soon as the plan exists.
  const isPlanTask =
    task?.type === 'plan_build' || task?.type === 'plan_chat' || task?.type === 'advisory';
  useEffect(() => {
    if (task?.status !== 'completed' || !isPlanTask || !task.repositoryId) {
      setPlanNodeCount(0);
      return;
    }
    let cancelled = false;
    const fetchCount = async () => {
      try {
        const res = await getPlanOverview(task.repositoryId!);
        if (!cancelled) setPlanNodeCount(res.nodeCount ?? 0);
      } catch {
        if (!cancelled) setPlanNodeCount(0);
      }
    };
    void fetchCount();
    const onFocus = () => void fetchCount();
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
    };
  }, [task?.status, task?.repositoryId, isPlanTask]);

  const reloadEvents = useCallback(async () => {
    const visit = taskReadScope.current;
    if (visit.id !== id) return;
    try {
      for (;;) {
        const held = activityRef.current;
        const kind = nextEventRequest(held, firstEventLoads.current);
        if (!kind) return;
        if (kind === 'first') firstEventLoads.current.add(visit);
        const data = await api
          .get<EventPage>(`/tasks/${id}/events?${refreshQuery(held)}`)
          .finally(() => {
            if (kind === 'first') firstEventLoads.current.delete(visit);
          });
        if (taskReadScope.current !== visit) return;
        const before = activityRef.current;
        const next = mergeEventPage(before, visit, kind, data);
        activityRef.current = next;
        setActivity(next);
        if (kind === 'first' || !data.hasMore || next === before) return;
      }
    } catch {
      // swallow
    }
  }, [id]);

  const loadOlderEvents = async () => {
    const visit = taskReadScope.current;
    setLoadingOlderFor(visit);
    try {
      const query = olderQuery(activityRef.current);
      const data = await api.get<EventPage>(`/tasks/${id}/events?${query}`);
      if (taskReadScope.current !== visit) return;
      activityRef.current = mergeEventPage(activityRef.current, visit, 'older', data);
      setActivity(activityRef.current);
    } catch {
      // swallow
    } finally {
      setLoadingOlderFor((current) => (current === visit ? null : current));
    }
  };

  useEffect(() => {
    void reload();
    const timer = setInterval(() => {
      void reload();
      if (tab === 'activity') void reloadEvents();
    }, 2000);
    return () => clearInterval(timer);
  }, [reload, reloadEvents, tab]);

  useEffect(() => {
    if (tab === 'activity') void reloadEvents();
  }, [tab, reloadEvents]);

  // Labels for each round > 0 group, derived in one pass so the divider and the fixed-
  // header badge stay consistent. A round group is named by the step it RE-ENTERS at: the
  // spec gates fork a new round at 04 / 03b ("Spec revision"), the auto-fix loop re-enters
  // at 07 ("Fix loop"), and a revalidation enters at 07c / 07b. Each kind has its own
  // counter, so revalidation never shifts the real fix-loop number. byStepId → divider text at the group's first row ("Spec revision
  // #1"); byRound → compact suffix for ANY row in that round ("spec rev 1") so the header
  // badge can label a mid-group step too.
  const roundLabels = useMemo(() => {
    const byStepId = new Map<string, string>();
    const byRound = new Map<number, string>();
    let specN = 0;
    let fixN = 0;
    let revalidationN = 0;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      if (step.round > 0 && (i === 0 || steps[i - 1]!.round !== step.round)) {
        const isSpecRevision =
          step.stepId === '04-phase-0b-pre-planning' || step.stepId === '03b-business-requirements';
        if (isSpecRevision) {
          const n = ++specN;
          byStepId.set(step.id, `Spec revision #${n}`);
          byRound.set(step.round, `spec rev ${n}`);
        } else if (step.stepId === '07c-ddev-reconcile' || step.stepId === '07b-phase-4-validate') {
          const n = ++revalidationN;
          byStepId.set(step.id, `Revalidation #${n}`);
          byRound.set(step.round, `revalidation ${n}`);
        } else {
          const n = ++fixN;
          byStepId.set(step.id, `Fix loop #${n}`);
          byRound.set(step.round, `fix loop ${n}`);
        }
      }
    }
    return { byStepId, byRound };
  }, [steps]);

  // The "frontier" step — the one the run is parked on / working (running / waiting_form /
  // waiting_cli), the one queued for a runtime slot, or a failed task's failure. Every step BELOW
  // it is pending and gets reset + re-run whenever an at-or-before step is retried, so those must
  // not offer their own Retry/Stop/Skip actions (the orchestrator's concurrency guard would just
  // skip acting on them, which reads as "nothing happened"). Steps ABOVE it keep their Retry —
  // that is how you re-run finished work.
  //
  // Ordered by (round, run_seq), never run_seq alone — see isAfterFrontier. Uses run_seq rather
  // than step_index (a static per-workflow-type offset, not run-monotonic when step families
  // interleave, e.g. an env-replicate prelude spliced into a workflow).
  //
  // LAST match per category, not first: a task can carry a failure in round 0 and another in
  // round 3, and picking the earlier one would push the real, furthest-along failure below the
  // frontier and strip the very Retry needed to recover it.
  const frontierKey = useMemo<StepOrderKey | null>(() => {
    const lastMatching = (pred: (s: TaskStep) => boolean): TaskStep | undefined => {
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i];
        if (s && pred(s)) return s;
      }
      return undefined;
    };
    const active =
      lastMatching(
        (s) => s.status === 'running' || s.status === 'waiting_form' || s.status === 'waiting_cli',
      ) ??
      // A step queued for a runtime slot is the frontier too: the park re-queues its row to
      // `pending` (+ a wait marker), so it matches none of the live statuses above even though the
      // task IS on it. Without this a parked task had no frontier at all, and the steps after it
      // kept offering their own Retry/Stop/Skip — the same buttons a running task already
      // suppresses on the steps it has not reached yet.
      lastMatching((s) => s.status === 'pending' && !!s.waitingStartedAt) ??
      lastMatching((s) => s.status === 'failed');
    return active ? { round: active.round, runSeq: active.runSeq } : null;
  }, [steps]);

  // Auto-scroll to the active step when it changes. For a step that shows a
  // terminal (running / waiting_cli with at least one CLI run) scroll to the
  // END of the last terminal so its output is fully in view, rather than the
  // step header which would hide it. Other steps scroll to the header so the
  // form / status stays visible.
  useEffect(() => {
    const container = stepsContainerRef.current;
    // Returning to the steps tab is a fresh view: the container remounts at the
    // top of the page. Clear the last-scrolled key (the 2s poll keeps writing it
    // while another tab is shown, so it would match and skip) and the
    // initial-scroll guard (the remounted active step is below the fold, so the
    // don't-yank-the-user check would skip too), and re-arm the
    // scroll-to-bottom-on-completion guard so a finished task lands on its
    // trailing CTAs the same way a page load does.
    const returnedToSteps = tab === 'steps' && prevTabRef.current !== 'steps';
    prevTabRef.current = tab;
    if (returnedToSteps) {
      prevScrollKeyRef.current = null;
      didInitialScrollRef.current = false;
      completedScrolledRef.current = false;
    }
    const activeStep =
      steps.findLast(
        (s) => s.status === 'waiting_form' || s.status === 'running' || s.status === 'waiting_cli',
      ) ??
      // Queued for a runtime slot: the park re-queues the row to `pending`, so without this the
      // page scrolled nowhere and left the user looking at leftover rows further down.
      steps.findLast((s) => s.status === 'pending' && s.waitingStartedAt);
    const activeId = activeStep?.id ?? null;
    // Loop re-entry: a gate revise / fix loop_back re-enters an EARLIER step, so the active
    // step's run_seq drops below the previously-active one (forward flow only increases it).
    // Capture the prior value first, then update the ref to the latest non-null run_seq so a
    // transient "no active step" tick between steps doesn't reset the baseline.
    const activeRunSeq = activeStep?.runSeq ?? null;
    const prevActiveRunSeq = prevActiveRunSeqRef.current;
    const prevActiveId = prevActiveIdRef.current;
    const loopReentry =
      activeRunSeq !== null && prevActiveRunSeq !== null && activeRunSeq < prevActiveRunSeq;
    if (activeRunSeq !== null) prevActiveRunSeqRef.current = activeRunSeq;
    if (activeId !== null) prevActiveIdRef.current = activeId;
    const showsTerminal =
      (activeStep?.cliInvocationCount ?? 0) > 0 &&
      (activeStep?.status === 'running' || activeStep?.status === 'waiting_cli');
    const auto = autoScrollTerminalsEnabled();
    // Re-run when the active step changes OR (with auto-scroll on) when that
    // step's terminal first appears: cliInvocationCount flips 0 -> >0 a moment
    // after the step starts running. Without the terminal trigger we'd only ever
    // scroll to the header — at the instant a step becomes active its terminal /
    // checkbox aren't in the DOM yet, and the old effect never re-ran once they
    // were. Keyed on `head` unless auto is on AND the terminal is up, so a user
    // who turned auto-scroll off keeps the scroll-to-header-once behavior.
    const scrollKey = activeId ? `${activeId}|${showsTerminal && auto ? 'term' : 'head'}` : null;
    if (scrollKey && scrollKey !== prevScrollKeyRef.current && container) {
      scrollTimersRef.current.forEach(clearTimeout);
      scrollTimersRef.current = [];

      const scrollToHeader = () => {
        container
          .querySelector(`[data-step-id="${activeId}"]`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      // Target pick and framing live in lib/terminal-autoscroll so this and the
      // per-step follow effect (StepTerminal) can never frame a terminal differently.
      const scrollToLastTerminal = (): boolean => {
        const stepEl = container.querySelector(`[data-step-id="${activeId}"]`);
        if (!stepEl) return false;
        return scrollToNewestActiveTerminal(stepEl);
      };

      // Follow the active step into view only when the user is already looking
      // at it. If they've scrolled away (e.g. up to re-read an earlier step's
      // review output), don't yank the page to the newly-active step or its
      // terminal. The first scroll after load is exempt so the initially
      // off-screen active step is still brought into view. The transition key
      // is consumed either way, so a skipped scroll won't re-fire when the user
      // scrolls back on their own.
      const activeStepEl = container.querySelector(`[data-step-id="${activeId}"]`);
      const rect = activeStepEl?.getBoundingClientRect();
      const activeStepInView = !rect || (rect.top < window.innerHeight && rect.bottom > 0);
      // A forward advance lands the new active step below the fold whenever the
      // just-finished step's card filled the viewport (e.g. confirming the tall
      // 06-run-config form, which then auto-advances 0s through 06a-db-migrate into
      // 06b): the new step is off-screen, so the in-view guard below would wrongly
      // skip the follow. Treat "the previously-active step is still in view" as "the
      // user is still watching the flow" and follow forward anyway. This stays
      // distinct from a user who scrolled far away during a long run — there the prev
      // step is off-screen too, so the guard still holds and we don't yank them.
      const prevActiveEl = prevActiveId
        ? container.querySelector(`[data-step-id="${prevActiveId}"]`)
        : null;
      const prevRect = prevActiveEl?.getBoundingClientRect();
      const prevActiveInView =
        !!prevRect && prevRect.top < window.innerHeight && prevRect.bottom > 0;
      // A loop re-entry (backward jump) overrides the don't-yank-if-off-screen guard: the
      // user just rejected / triggered a re-run and should be followed to the re-entered step.
      if (didInitialScrollRef.current && !activeStepInView && !prevActiveInView && !loopReentry) {
        prevScrollKeyRef.current = scrollKey;
        return;
      }
      didInitialScrollRef.current = true;

      if (!showsTerminal || !auto) {
        scrollToHeader();
        // The just-finished step's terminal collapses a tick later (its
        // autoExpand flips false and the run panels unmount), removing a large
        // chunk of vertical space ABOVE this header and shoving it back out of
        // view — so the scroll above, computed against the still-expanded
        // layout, lands too high (often near page top). Re-apply once the
        // collapse settles. Timers are cleared on the next key change / unmount.
        [150, 400].forEach((delay) =>
          scrollTimersRef.current.push(setTimeout(scrollToHeader, delay)),
        );
      } else if (!scrollToLastTerminal()) {
        // Terminal panels mount after an async invocations fetch, so the first
        // attempt can run before they exist — retry until they're in the DOM.
        const attempt = () => {
          if (scrollToLastTerminal()) {
            scrollTimersRef.current.forEach(clearTimeout);
            scrollTimersRef.current = [];
          }
        };
        [200, 500, 900].forEach((delay) => {
          scrollTimersRef.current.push(setTimeout(attempt, delay));
        });
      }
    }
    prevScrollKeyRef.current = scrollKey;
  }, [steps, tab]);

  // Clear any pending scroll retries on unmount.
  useEffect(() => () => scrollTimersRef.current.forEach(clearTimeout), []);

  // The route component can survive an :id change without remounting; reset the
  // initial-scroll guard so a freshly opened task still scrolls to its active
  // step once.
  useEffect(() => {
    didInitialScrollRef.current = false;
  }, [id]);

  // When the task completes, trailing CTAs render BELOW the last step: the
  // KB-draft "Review N drafts" button, the upgrade "Back to repositories"
  // button, and the total-time row. The active-step auto-scroll above stops
  // firing on completion (no step is active anymore), so the view is left at
  // the final step's header and those buttons sit off-screen. Scroll the
  // container's bottom into view once, when the task finishes. Keyed on `tab`
  // too: if completion lands while another tab is showing, the steps container
  // is unmounted (ref null) — re-run so the scroll fires when steps is shown.
  useEffect(() => {
    const container = stepsContainerRef.current;
    if (!container) return;
    if (task?.status !== 'completed') {
      completedScrolledRef.current = false;
      return;
    }
    if (completedScrolledRef.current) return;
    completedScrolledRef.current = true;
    // Cancel pending active-step re-scroll timers so they can't yank the view
    // back up to the final step header after we reach the bottom.
    scrollTimersRef.current.forEach(clearTimeout);
    scrollTimersRef.current = [];
    const scrollToBottom = () => {
      container.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    };
    scrollToBottom();
    // The just-finished step's terminal collapses a tick later, shifting the
    // layout; re-apply so the final position accounts for the shorter page.
    [150, 400, 800].forEach((delay) =>
      scrollTimersRef.current.push(setTimeout(scrollToBottom, delay)),
    );
  }, [task?.status, tab]);

  // An explicit history selection wins over the automatic scroll scheduled
  // when the Steps tab remounts, including a completed task's bottom scroll.
  useEffect(() => {
    if (!historyStepToFocus || tab !== 'steps') return;
    scrollTimersRef.current.forEach(clearTimeout);
    scrollTimersRef.current = [];
    const target = stepsContainerRef.current?.querySelector<HTMLElement>(
      `[data-step-id="${historyStepToFocus}"]`,
    );
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setHistoryStepToFocus(null);
  }, [historyStepToFocus, tab]);

  const providerRequest = useRef(0);
  const appliedProviderRequest = useRef(0);
  const refreshProviders = useCallback(async () => {
    const request = ++providerRequest.current;
    let data: CliProvidersResponse;
    try {
      data = await api.get<CliProvidersResponse>('/cli-providers');
    } catch {
      // A transient failure must not tear down an attached shell.
      return;
    }
    // A newer success supersedes a slow response. A newer failure leaves it useful.
    if (request <= appliedProviderRequest.current) return;
    appliedProviderRequest.current = request;
    setProviders((prev) => keepUnchangedRows(prev, data.providers));
    setDefaultCliProviderId(data.defaultProviderId ?? null);
    setTerminalPick((pick) =>
      pick && data.providers.some((p) => p.id === pick.providerId && p.enabled) ? pick : null,
    );
  }, []);

  useEffect(() => {
    refreshProviders();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refreshProviders();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      // Ignore every outstanding response from this mount.
      appliedProviderRequest.current = providerRequest.current;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refreshProviders]);

  // The list and task arrive independently. Prefer the task CLI until Terminal opens
  // a shell, then keep that selection (automatic or manual) while it remains enabled.
  const pickedProviderId = terminalPick?.taskId === id ? terminalPick.providerId : null;
  const terminalCliProviderId =
    [pickedProviderId, task?.cliProviderId, defaultCliProviderId].find((id) =>
      providers.some((p) => p.id === id && p.enabled),
    ) ?? null;

  // The single step (if any) currently blocked on user input. Its focused-and-
  // visible time is tracked as "user active time"; everything else pauses.
  // A terminal task can leave a step parked in waiting_form (e.g. cancelled
  // mid-gate) — nothing waits on the user anymore, so don't count or post. A dead task likewise.
  const recovery = task?.id === id && pendingRestore?.canResolve ? pendingRestore : undefined;
  const openRecovery = useCallback(
    () => setResolveObligation(recovery?.obligationId ?? null),
    [recovery?.obligationId],
  );
  const taskDead = task != null && isTaskDead(task);
  const taskEnded =
    task?.status === 'completed' || task?.status === 'failed' || task?.status === 'cancelled';
  const activeWaitingStep =
    taskEnded || taskDead ? null : (steps.findLast(isAwaitingFormInput) ?? null);
  const userActive = useUserActiveTimer(
    id,
    // The step ROW id (unique per fix-loop round), so the live timer + the task total
    // attach to the CURRENT round only — not every row that shares this stepId.
    activeWaitingStep?.id ?? null,
    activeWaitingStep?.userActiveMs ?? 0,
  );

  // The Editor opens the task's GIT WORKTREE as its sole workspace folder, so the tab is
  // gated two ways:
  //  - Disabled outright for completed/cancelled tasks: the worktree and branch are reaped
  //    at task end, so even a read-only source would be empty and a fresh editor would be
  //    rooted at a path that no longer exists. 'failed' stays editable (runtime kept for
  //    recovery).
  //  - Disabled until the worktree exists. Worktree-using types (workflow, run_app — see
  //    buildRunList / SPINE) create it in the mandatory 01-worktree-setup step; opening the
  //    editor earlier would root at the repo checkout (wrong folder) or a path not there
  //    yet. Step rows are created lazily, so the readiness signal must be POSITIVE — that
  //    step present AND done, OR skipped: run_app may skip 01-worktree-setup to run from
  //    the repo root, and the IDE then roots there (resolveDdevWorkspace's repo-root
  //    fallback), so a skipped step is just as "ready" as a done one. Other types
  //    (onboarding) edit the repo root and have no worktree step, so they are not
  //    worktree-gated.
  // Switch away if the user is sitting on the Editor tab while it is (or becomes) disabled.
  const usesWorktree = taskUsesWorktree(task);
  const worktreeReady =
    !usesWorktree ||
    steps.some(
      (s) => s.stepId === '01-worktree-setup' && (s.status === 'done' || s.status === 'skipped'),
    );
  const editorDisabled =
    task?.status === 'completed' || task?.status === 'cancelled' || !worktreeReady;
  useEffect(() => {
    if (editorDisabled && tab === 'editor') setTab('steps');
  }, [editorDisabled, tab]);
  // The Terminal shell is gated exactly like the Editor: enabled on 'failed' (the
  // worktree + sandbox survive for recovery), disabled on completed/cancelled (the
  // worktree is reaped) and until 01-worktree-setup has prepared the worktree —
  // otherwise the shell's persistent tmux session would be rooted at the repo
  // checkout (wrong branch). Mirrors terminal-session-manager's openSession gate.
  // The tab itself stays open, so the shell can say why it is unavailable.
  const terminalDisabled =
    task?.status === 'completed' || task?.status === 'cancelled' || !worktreeReady;
  const terminalDisabledReason: 'ended' | 'preparing' =
    task?.status === 'completed' || task?.status === 'cancelled' ? 'ended' : 'preparing';

  async function submitStep(step: TaskStep, values: FormValues) {
    setActionNotice(null);
    submittedPark.current = step.waitingStartedAt;
    setSubmittingRowId(step.id);
    setSubmitError(null);
    try {
      const schema = step.formSchema as FormSchema | null;
      if (schema?.submitAction === 'clarify') {
        // Mid-step clarification (e.g. the merge-resolver). The answer must NOT
        // overwrite the step's form values, so it goes to /clarify (task_events).
        const field = schema.fields.find(
          (field) => field.type === 'text' || field.type === 'textarea',
        );
        if (!field) throw new Error('The clarification form has no answer field.');
        await api.post(`/tasks/${id}/steps/${step.stepId}/clarify`, {
          answer: String(values[field.id] ?? ''),
        });
      } else {
        await api.post(`/tasks/${id}/steps/${step.stepId}/submit`, {
          values,
          stepRowId: step.id,
          waitingStartedAt: step.waitingStartedAt,
        });
      }
      await reload();
      // Keep button disabled here. The effect below clears `submittingRowId` once the
      // step's status leaves `waiting_form`, which is when the form unmounts
      // (success) or is replaced by a retry button (failure), or once the worker
      // reoffers the form under a new park stamp (a refused answer). Clearing in a
      // `finally` re-enabled the button between reload and backend transition.
    } catch (err) {
      if ((err as ApiError)?.code === 'step_form_stale') await reload().catch(() => {});
      setSubmitError({
        stepRowId: step.id,
        message: (err as Error).message ?? 'Failed to submit step',
      });
      setSubmittingRowId((rowId) => (rowId === step.id ? null : rowId));
    }
  }

  useEffect(() => {
    if (shouldClearSubmitting(submittingRowId, steps, submittedPark.current)) {
      setSubmittingRowId(null);
    }
  }, [steps, submittingRowId]);

  async function runAction(action: TaskAction) {
    setActionNotice(null);
    setActionError(null);
    try {
      if (action === 'start') {
        const result = await startTaskWithAttachmentConfirmation(id);
        if (!result) {
          setTab('attachments');
          return;
        }
      } else {
        const result = await api.post<Partial<StopActivityResult>>(`/tasks/${id}/action`, {
          action,
        });
        setActionNotice(sandboxKillNotice(result));
      }
      await reload();
    } catch (err) {
      setActionError(
        budgetResumeNotice(err as ApiError) ?? (err as Error).message ?? 'Action failed',
      );
      setActionBlockerId(orderingConflictTaskId(err));
    }
  }

  // Stop the running CLI step without ending the task (vs runAction('cancel'),
  // which tears everything down). Leaves the task open/restartable.
  async function stopActiveCli() {
    setActionNotice(null);
    setActionError(null);
    try {
      const result = await api.post<StopActivityResult>(`/tasks/${id}/cancel-active-cli`, {});
      setActionNotice(stopResultNotice(result));
      await reload();
    } catch (err) {
      setActionError((err as Error).message ?? 'Stop failed');
    }
  }

  async function runStepAction(
    step: TaskStep,
    action: StepAction,
    opts?: { overrideLocalModel?: boolean; timeoutMinutes?: number },
  ) {
    // Downstream by TRUE run order (run_seq): retrying re-runs the WHOLE tail after
    // this step — pending steps run too, non-pending ones are also reset first — so
    // count EVERY later step, which is what the user sees in the list. (Counting only
    // non-pending undercounts to ~1 whenever the tail hasn't run yet.) Fall back to
    // step_index for legacy rows with no run_seq. Same ROUND only, matching what the
    // retry endpoint actually resets — counting every round's cards overstated the
    // cascade on any task that has been through a fix loop.
    const downstreamCount = steps.filter(
      (s) =>
        s.round === step.round &&
        (step.runSeq != null && s.runSeq != null
          ? s.runSeq > step.runSeq
          : s.stepIndex > step.stepIndex),
    ).length;
    const label = opts?.overrideLocalModel
      ? 'Run this step on the current local model anyway?\n\nLocal models are unreliable at rewriting long-lived project files (skills, agents, config) and may produce low-quality or damaging output. Proceed only if you understand the risk.'
      : opts?.timeoutMinutes
        ? `Retry this step with a ${opts.timeoutMinutes}-minute CLI timeout?${downstreamCount ? ` ${downstreamCount} downstream step(s) will also be reset and re-run.` : ''}`
        : action === 'retry_ai'
          ? 'Spawn an AI agent to diagnose and fix this failure, then re-run the step?'
          : action === 'abort'
            ? 'Abort this step and cancel the task? The environment will be torn down.'
            : action === 'skip'
              ? step.stepId === '01-worktree-setup'
                ? 'Work from the project root (the repo’s current branch) instead of an isolated branch/worktree? You can still commit your edits at the end.'
                : step.stepId === '01e-external-kb-sync'
                  ? 'Skip this step and remove the finished knowledge proposal? Your own edits from before the sync or during review stay. Overlapping files need manual review. Edits you make to the knowledge base or learnings while the agent runs count as the agent’s edits, so skipping also removes them.'
                  : 'Skip this step and continue to the next step?'
              : action === 'resume'
                ? (step.agentCounts?.failed ?? 0) > 0
                  ? // Fan-out resume. It must state the cascade: a step that DEGRADED ended
                    // `done`, so the endpoint resets what already consumed its result. A step
                    // still sitting `failed` has nothing downstream that ran, and resets none.
                    `Re-run ${step.agentCounts.failed} failed terminal(s) and keep the ${step.agentCounts.done} that finished?${
                      step.status === 'done' && downstreamCount
                        ? ` ${downstreamCount} downstream step(s) will also be reset and re-run.`
                        : ''
                    }`
                  : resumesSavedReplies(step)
                    ? 'Apply the saved agent replies again? Any missing replies will be re-run.'
                    : step.iterationCount > 0
                      ? `Resume this step from the last completed pass (${step.iterationCount} kept) with the currently-selected CLI?`
                      : `Resume this step's first pass with the currently-selected CLI?`
                : downstreamCount
                  ? `Retry this step? ${downstreamCount} downstream step(s) will also be reset and re-run.`
                  : 'Retry this step?';
    if (!confirm(label)) return;
    setStepActionBusy(step.stepId);
    setStepActionError(null);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await api.post<StepActionResponse>(
        `/tasks/${id}/steps/${step.stepId}/action`,
        {
          action,
          round: step.round,
          overrideLocalModel: opts?.overrideLocalModel,
          timeoutMinutes: opts?.timeoutMinutes,
        },
      );
      setActionNotice(sandboxKillNotice(result));
      await reload();
    } catch (err) {
      setStepActionError({
        stepId: step.stepId,
        message: (err as Error).message ?? `${action} failed`,
      });
      showOrderingBlocker(err);
    } finally {
      setStepActionBusy(null);
    }
  }

  // Post-login auto-retry flow: after the user completes a CLI login triggered
  // from a `cli_login_required` error hint, we prompt them to confirm retrying
  // the step so they don't have to hunt for the Retry button themselves.
  const { requireCliLogin } = useCliLogin();
  const [pendingLoginRetry, setPendingLoginRetry] = useState<TaskStep | null>(null);

  function openCliLoginForStep(step: TaskStep) {
    if (step.errorHint?.type !== 'cli_login_required') return;
    const { providerId, providerName } = step.errorHint;
    requireCliLogin({
      providerId,
      providerLabel: providerName,
      providerName: providerName as CliProviderName,
      onComplete: () => setPendingLoginRetry(step),
    });
  }

  async function confirmPostLoginRetry() {
    const step = pendingLoginRetry;
    if (!step) return;
    setPendingLoginRetry(null);
    setStepActionBusy(step.stepId);
    setStepActionError(null);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await api.post<StepActionResponse>(
        `/tasks/${id}/steps/${step.stepId}/action`,
        {
          action: 'retry',
          round: step.round,
        },
      );
      setActionNotice(sandboxKillNotice(result));
      await reload();
    } catch (err) {
      setStepActionError({
        stepId: step.stepId,
        message: (err as Error).message ?? 'retry failed',
      });
      showOrderingBlocker(err);
    } finally {
      setStepActionBusy(null);
    }
  }

  async function changeStepProvider(
    stepId: string,
    cliProviderId: string | null,
    role: string | undefined,
    round: number,
    effortLevel?: string,
    remember?: boolean,
  ) {
    setStepProviderBusy(stepId);
    setStepProviderError(null);
    setActionNotice(null);
    // Paint the pick before the round-trip; the 2s poll reconciles either way, same as
    // the auto-continue flip above. A choice is keyed by (task, step, role) with no
    // round, so every round's row of this step moves together — matching what the
    // reload would return.
    //
    // Paint the id off the loaded provider row rather than the raw dropdown value. This
    // write is the only place a DOM value reaches component state without passing through
    // the server first, and the id ends up in the usage chip's reconnect href — an id
    // that is not in `providers` is not one this page can render anything for anyway.
    // The PATCH still sends what was picked; the server is the authority on it.
    const picked = providers.find((p) => p.id === cliProviderId)?.id ?? null;
    setSteps((rows) =>
      rows.map((s) => (s.stepId === stepId ? applyCliPreference(s, picked, role, effortLevel) : s)),
    );
    // Same paint for a step chosen from the CLIs tab: it has no row, so it is absent from
    // `steps` and the map above is a no-op for it — without this its dropdown snaps back
    // to the old value until the next poll.
    setUpcomingCliSteps((rows) =>
      rows.map((s) => (s.stepId === stepId ? applyCliPreference(s, picked, role, effortLevel) : s)),
    );
    try {
      // effortLevel omitted (a CLI-only change) clears the stored effort server-side,
      // so the dropdown resets to the new CLI's default on reload; sent (an effort
      // change) pins the effective CLI + the chosen effort for this (step, role).
      const result = await api.patch<Partial<StopActivityResult>>(
        `/tasks/${id}/steps/${stepId}/cli-provider`,
        {
          cliProviderId,
          round,
          ...(role ? { role } : {}),
          ...(effortLevel !== undefined ? { effortLevel } : {}),
          ...(remember ? { remember: true } : {}),
        },
      );
      setActionNotice(sandboxKillNotice(result));
      await reload();
    } catch (err) {
      // Resync rather than restoring a captured snapshot: a poll may have landed while
      // the PATCH was in flight, and rolling back to pre-click state would undo it.
      await reload();
      setStepProviderError({
        stepId,
        message: (err as Error).message ?? 'Failed to change provider',
      });
    } finally {
      setStepProviderBusy(null);
    }
  }

  function startRename() {
    if (!task) return;
    setTitleDraft(task.title);
    setRenameError(null);
    setRenaming(true);
  }

  async function saveRename() {
    const next = titleDraft.trim();
    if (!next) {
      setRenameError('Title cannot be empty');
      return;
    }
    if (task && next === task.title) {
      setRenaming(false);
      return;
    }
    setRenameBusy(true);
    setRenameError(null);
    try {
      await api.patch(`/tasks/${id}`, { title: next });
      await reload();
      setRenaming(false);
    } catch (err) {
      setRenameError((err as Error).message ?? 'Failed to rename task');
    } finally {
      setRenameBusy(false);
    }
  }

  async function toggleAutoContinue() {
    if (!task || autoContinueBusy) return;
    setActionError(null);
    setActionNotice(null);
    const next = !task.autoContinue;
    setAutoContinueBusy(true);
    // Optimistic flip; the 2s poll reconciles with the server either way.
    setTask((t) => (t ? { ...t, autoContinue: next } : t));
    try {
      await api.patch(`/tasks/${id}`, { autoContinue: next });
    } catch (err) {
      setTask((t) => (t ? { ...t, autoContinue: !next } : t));
      setActionError((err as Error).message ?? 'Failed to update auto-continue');
    } finally {
      setAutoContinueBusy(false);
    }
  }

  /** Repoint the per-step recap, or switch it off, at any point in the task's life.
   *
   *  Optimistic like the auto-continue flip above and reconciled by the same 2s poll. Both
   *  fields go through one call because the server takes them together; sending only the one
   *  that changed is what keeps `summaryCliProviderId: null` meaning INHERIT rather than
   *  colliding with "not sent". */
  async function changeSummaryCli(patch: {
    summaryCliProviderId?: string | null;
    summaryLlmEnabled?: boolean;
  }) {
    if (!task || summaryCliBusy) return;
    const before = {
      summaryCliProviderId: task.summaryCliProviderId ?? null,
      summaryLlmEnabled: task.summaryLlmEnabled ?? true,
    };
    setSummaryCliBusy(true);
    setSummaryCliError(null);
    setTask((t) => (t ? { ...t, ...patch } : t));
    try {
      await api.patch(`/tasks/${id}/summary-cli`, patch);
    } catch (err) {
      setTask((t) => (t ? { ...t, ...before } : t));
      setSummaryCliError((err as Error).message ?? 'Failed to change the summary CLI');
    } finally {
      setSummaryCliBusy(false);
    }
  }

  cardActionsRef.current = {
    submitStep,
    runStepAction,
    retryStepById: async (stepId) => {
      const target = steps.findLast((s) => s.stepId === stepId);
      if (target) await runStepAction(target, 'retry');
    },
    stopActiveCli,
    openCliLoginForStep,
    changeStepProvider,
    toggleAutoContinue,
  };

  // Takeover only when there is nothing to show. A refresh that fails while the
  // task is on screen is not a load failure: swapping the page for a red box
  // would tear down the step cards and their live terminals over a hiccup that
  // the next 2s tick usually undoes. That case renders a banner below instead.
  // Where this task was opened from, when the tab remembers it: a plan node, a
  // filtered list, another task. Null in a new tab or after a reload — see
  // lib/task-origin — which is why every fallback below is the plain list.
  const origin = taskOrigin(`/tasks/${id}`);

  if (error && !task) {
    return (
      <div className="flex flex-col gap-4">
        <Link href={origin?.href ?? '/tasks'} className="text-sm text-indigo-400 underline">
          {origin?.label ?? 'Back to tasks'}
        </Link>
        <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </div>
      </div>
    );
  }

  if (!task) {
    return (
      <div className="flex flex-col gap-4">
        <Link href={origin?.href ?? '/tasks'} className="text-sm text-indigo-400 underline">
          {origin?.label ?? 'Back to tasks'}
        </Link>
        <div className="text-sm text-neutral-500">Loading...</div>
      </div>
    );
  }

  // Upgrade/rollback tasks (both type 'onboarding_upgrade'; rollback is
  // metadata.mode === 'rollback') return to the repositories list rather than
  // the tasks list.
  const isUpgradeTask = task.type === 'onboarding_upgrade';
  const backHref = origin?.href ?? (isUpgradeTask ? '/repos' : '/tasks');
  const backLabel = origin?.label ?? (isUpgradeTask ? 'Back to repositories' : 'Back to tasks');
  const taskFinished = task.status === 'completed' || task.status === 'cancelled';
  const badgeKind = taskBadgeKind(task);
  const deadNote = deadBanner(task, deadSteps);
  const stopNote = moduleStopBanner(task, stop);
  // Stop also covers the current pending row before its runner claims it.
  // The environment stays available and the failed task can be retried.
  const stepRunning = steps.some((s) => s.status === 'running' || s.status === 'waiting_cli');
  const pointedStep = steps.find(
    (s) => s.stepId === task.currentStepId && s.round === (task.currentRound ?? 0),
  );
  const menu = taskMenuKeys(task, { stepRunning, currentStepStatus: pointedStep?.status });
  // A failed task failed AT a step. The top-level Retry must re-run that step
  // (reset it + downstream, re-execute), which is exactly the per-step Retry —
  // NOT the task-level `start` action, which re-walks from the first step and
  // stalls on the still-failed step without re-executing it. Fall back to the
  // task-level retry only when nothing is marked failed (e.g. an orchestrator-
  // level failure before any step ran).
  const failedStep = steps.findLast((s) => s.status === 'failed');
  // Mirror the failed step's own primary button (primaryRecovery) instead of hardcoding
  // `retry`: on a multi-pass step that is Resume, so the header no longer discards passes
  // the CLIs already delivered.
  const headerRecovery = failedStep ? primaryRecovery(failedStep, steps, frontierKey) : null;
  // The step the run is currently parked on — the only card that offers the
  // auto-continue checkbox (passed steps can't be auto-continued anymore).
  const currentStep =
    steps.findLast(
      (s) => s.status === 'waiting_form' || s.status === 'running' || s.status === 'waiting_cli',
    ) ?? failedStep;

  // Fixed-header badge text. Served by the API (derived from the task's own current-step
  // pointer, with the rejection-round / in-place-pass suffix already applied) and rendered
  // verbatim, because the LISTING shows the same string — computing it a second time here
  // is how the two surfaces came to name the same step differently. Falls back to the local
  // rows when an older api omits it.
  const currentStepBadgeText = task.currentStepLabel ?? (currentStep ? currentStep.title : '');

  // The subscription-usage chip follows the CLIs of the step the run is parked on (or the
  // task default): a Codex step shows Codex's windows, a Claude step shows Claude's.
  //
  // PLURAL, because a fan-out step resolves a provider per SEAT — 08c-code-review can be
  // spending three subscriptions at once. Reading only `preferredCliProviderId` (the
  // 'default' row) named a CLI that none of its agents were running on, and its reconnect
  // prompt covered only that one, so a dead token on a seat CLI failed the step in silence.
  const taskEffectiveCliProviderId =
    task.effectiveCliProviderId !== undefined
      ? task.effectiveCliProviderId
      : (task.cliProviderId ?? null);
  const usageProviderIds = stepCliProviderIds({
    step:
      currentStep ??
      steps.find((s) => s.stepId === task.currentStepId && s.round === task.currentRound) ??
      upcomingCliSteps.find((s) => s.stepId === task.currentStepId) ??
      null,
    taskCliProviderId: taskEffectiveCliProviderId,
    listedProviderIds: new Set(providers.map((p) => p.id)),
  });

  return (
    <div className="flex flex-col gap-6">
      <DerivedTaskWarnings warnings={derivedWarnings} />
      <TaskHistoryPanel
        history={history}
        roundLabels={roundLabels.byRound}
        onSelectStep={(stepId) => {
          setTab('steps');
          setHistoryStepToFocus(stepId);
        }}
      />
      {titleStripVisible && (
        // data-fixed-title-strip: StaleBuildBanner parks itself directly under this strip and
        // MEASURES it rather than carrying a copy of its height — the height is padding plus a
        // line box, so any type or spacing change here would silently move it out from under.
        // Its items hide by the strip's own width (@container), not the viewport's: the sidebar
        // beside it takes anything from 56 to 484px of the screen.
        <div
          data-fixed-title-strip
          className="@container fixed left-[var(--haive-sidebar-w,16rem)] right-0 top-0 z-30 flex items-center gap-2 border-b border-neutral-800 bg-neutral-950/90 px-4 py-2 backdrop-blur @sm:gap-3 md:px-8"
        >
          {/* Same destination as the header link the strip replaces, so scrolling never
              costs the user the way out. */}
          <Link
            href={backHref}
            aria-label={backLabel}
            title={backLabel}
            className="shrink-0 text-indigo-400 hover:text-indigo-300"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          {/* The SCORE only — no arrows. The strip is a scrolled-past summary, so it states the
              priority in the same place the listing and the page header do; the control itself
              stays in the header, one screen away, where a misclick is not a stray vote.
              Hidden at the default 0, like every other conditional in this strip: an unvoted
              task has nothing to say here, and a column of "0" is noise on most pages. */}
          {(task.voteScore ?? 0) !== 0 && (
            <span
              className={`shrink-0 font-mono text-xs tabular-nums ${voteToneClass(task.voteScore ?? 0)}`}
              title={`Priority ${formatVoteScore(task.voteScore ?? 0)} — vote in the task header above.`}
            >
              {formatVoteScore(task.voteScore ?? 0)}
            </span>
          )}
          {/* Capped, because the title is the only elastic item on the row and without a
              ceiling it takes its full natural width — MEASURED at 1920px a 62-character
              title occupied 565px, which left the badge run ending 12px short of the usage
              meters and squeezed the step badge to 295px of its 244. The cap is inert wherever
              the row is already tight (identical layout at 1280px), so it costs nothing there;
              where there IS room it hands the slack to the two ml-auto chips, which is what
              finally puts air on both sides of the meters. Full string stays on hover and in
              the page header one scroll up. */}
          <p
            className="min-w-20 max-w-[20rem] truncate text-sm font-semibold text-indigo-300 @sm:min-w-0"
            title={task.title}
          >
            {task.title}
          </p>
          {/* Keep the final status visible after the main header scrolls away. */}
          {badgeKind === 'finished' ? (
            <Badge variant={taskStatusVariant(task.status)} className="shrink-0">
              {task.status}
            </Badge>
          ) : badgeKind === 'dead' ? (
            <Badge variant="error" className="shrink-0">
              dead
            </Badge>
          ) : badgeKind === 'paused' ? (
            <Badge variant="warning" className="shrink-0">
              paused
            </Badge>
          ) : null}
          {task.repository && (
            <Badge
              variant="default"
              className="min-w-0 shrink gap-1 border-violet-800/60 bg-violet-900/60 text-violet-300 @max-3xl:hidden"
              title={task.repository.name}
            >
              <FolderGit2 className="h-3 w-3 shrink-0" />
              <span className="truncate">{task.repository.name}</span>
            </Badge>
          )}
          {task.executionPath && (
            <Badge
              variant={executionPathVariant(task.executionPath)}
              className="shrink-0 gap-1 @max-3xl:hidden"
            >
              <Route className="h-3 w-3" />
              {EXECUTION_PATH_LABELS[task.executionPath]}
            </Badge>
          )}
          {!taskFinished && currentStep && (
            <Badge variant="warning" className="min-w-0 shrink gap-1" title={currentStepBadgeText}>
              <CircleDot className="h-3 w-3 shrink-0" />
              <span className="truncate">{currentStepBadgeText}</span>
            </Badge>
          )}
          {/* Usage chip centers in the gap between the left badges and the right
              pace chip: its ml-auto + the pace chip's own ml-auto split the free
              space evenly on each side. Collapses to the strip's gap-3 at low res.
              It needs a wide strip: its meters would otherwise squeeze the title to nothing,
              and the page header carries them one scroll up. */}
          <HeaderUsageChip
            providerIds={usageProviderIds}
            providers={providers}
            className="ml-auto @max-7xl:hidden"
          />
          <HeaderPaceChip task={task} steps={steps} userActive={userActive} />
          <TaskHistoryBell history={history} compact />
        </div>
      )}
      {/* ONE column, not a title column beside an actions column. The actions used to be
          the second half of a `justify-between` row, which top-aligned them against the
          column's FIRST line — the back link — so the meter and the menu sat a line above
          the badges, and the shrinkable actions column was narrower (120px) than the usage
          chip inside it (141px), which then overflowed and wrapped on top of the button.
          Both go away once the cluster is an item of the title row itself. */}
      <div className="flex min-w-0 flex-col gap-1">
        <Link href={backHref} className="text-xs text-indigo-400 underline">
          {backLabel}
        </Link>
        <div ref={titleRowRef} className="flex flex-wrap items-center gap-2">
          {renaming ? (
            <>
              <Input
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveRename();
                  else if (e.key === 'Escape') setRenaming(false);
                }}
                maxLength={512}
                autoFocus
                className="w-full text-lg md:w-80"
              />
              <Button size="sm" disabled={renameBusy} onClick={() => void saveRename()}>
                {renameBusy ? 'Saving…' : 'Save'}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={renameBusy}
                onClick={() => setRenaming(false)}
              >
                Cancel
              </Button>
            </>
          ) : (
            <>
              <TaskVote taskId={task.id} score={task.voteScore ?? 0} className="shrink-0" />
              {/* Same affordance as the plan detail panel's node title: a pencil in front
                  of the name rather than a labelled button after it, so the two title
                  editors read the same way. Bare button, not <Button> — a chrome-less icon
                  beside a heading is what the plan panel established. */}
              <button
                type="button"
                title="Rename"
                onClick={startRename}
                className="shrink-0 text-neutral-500 hover:text-neutral-200"
              >
                <Pencil className="h-4 w-4" />
                <span className="sr-only">Rename</span>
              </button>
              {/* The one elastic item in this row. Every sibling is a fixed-size label, so
                  they carry shrink-0 and the title absorbs the whole squeeze — otherwise
                  flex shrinks the badges too and a rounded-full pill renders its text over
                  two lines. `title` keeps the full string reachable on hover, and the
                  sticky strip above shows it as well.

                  The floor is what stops that trade going the other way: with shrink-0
                  siblings and a min-width of 0, MEASURED at a 1280px viewport this title
                  was squeezed to 1px — the badges fit and the title was simply gone. The
                  row wraps instead, so a viewport too narrow for both pushes badges onto a
                  second line rather than erasing what the page is about. Below md the floor is
                  smaller, since 18rem is wider than a phone's whole row. */}
              <h1
                className="min-w-[10rem] flex-1 truncate text-2xl font-bold text-neutral-50 md:min-w-[18rem]"
                title={task.title}
              >
                {task.title}
              </h1>
              {/* One flex ITEM, not seven. Wrapping is all-or-nothing that way: the group
                  either sits to the right of the title or drops to its own line intact,
                  instead of splitting mid-run with two badges stranded below the rest.
                  shrink-0 is what makes that decision all-or-nothing; max-w-full is what
                  stops it becoming a horizontal overflow once the group is alone on its
                  line and still too wide, and flex-wrap then lets the badges stack inside
                  it. So the group never squashes a pill, and a future sixth badge wraps
                  within the cluster rather than off the page. */}
              <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
                {/* Paused, or queued behind a capacity cap: the task row still says
                    `running` in both cases, so show the real state instead (same precedence
                    as the tasks listing — paused wins, and the server suppresses slotWait
                    while it is set, so the two can never both be true). A dead task keeps the
                    status it died in, so it is named ahead of both. */}
                {badgeKind === 'finished' ? (
                  <Badge variant={taskStatusVariant(task.status)} className="shrink-0">
                    {task.status}
                  </Badge>
                ) : badgeKind === 'dead' ? (
                  <Badge variant="error" className="shrink-0">
                    dead
                  </Badge>
                ) : badgeKind === 'paused' ? (
                  <Badge variant="warning" className="shrink-0">
                    paused
                  </Badge>
                ) : badgeKind === 'slotWait' && task.slotWait ? (
                  <SlotWaitBadge slotWait={task.slotWait} className="shrink-0" />
                ) : (
                  <Badge variant={taskStatusVariant(task.status)} className="shrink-0">
                    {task.status}
                  </Badge>
                )}
                <Badge className="shrink-0">{taskTypeLabel(task)}</Badge>
                {task.executionPath && (
                  <Badge variant={executionPathVariant(task.executionPath)} className="shrink-0">
                    {EXECUTION_PATH_LABELS[task.executionPath]}
                  </Badge>
                )}
                {task.repository && (
                  <Badge
                    variant="info"
                    className="max-w-full shrink-0"
                    title={task.repository.name}
                  >
                    <span className="truncate">repo: {task.repository.name}</span>
                  </Badge>
                )}
                {/* Which model ANSWERED, not which one is configured — captured by the
                  00-model-health canary from the CLI's own stream. Shown only when a CLI
                  actually reported one; codex and amp report none, and an empty badge
                  would read as "no model" rather than "this CLI does not say". */}
                {task.modelIdentity?.served && (
                  <Badge
                    variant={task.modelIdentity.match === 'differs' ? 'warning' : 'info'}
                    className="shrink-0"
                    title={
                      task.modelIdentity.match === 'differs'
                        ? `Configured ${task.modelIdentity.requested ?? 'unknown'}, but ${task.modelIdentity.served} answered.`
                        : `Requested ${task.modelIdentity.requested ?? 'unknown'} · reported by ${task.modelIdentity.source ?? 'unknown'}`
                    }
                  >
                    model: {task.modelIdentity.served}
                  </Badge>
                )}
              </div>
            </>
          )}
          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center gap-2">
            {/* The same chip the fixed title strip carries, because the strip only exists once
                  the header has scrolled away — at the top of the page, which is where a run is
                  started and where a dead token has to be repaired, there was no reading of what
                  allowance is left. */}
            <HeaderUsageChip
              providerIds={usageProviderIds}
              providers={providers}
              className="max-w-full flex-wrap"
            />
            <ActionMenu
              items={[
                // A task created but never enqueued — the plan builder does that so
                // attachments land before the first step reads them. Keyed on the
                // STATUS, which is what actually proves it never started; the
                // metadata only records how it was made. Idempotent server-side, so
                // a double-click cannot enqueue two starts.
                menu.includes('start') && {
                  key: 'start',
                  label: 'Start',
                  icon: Play,
                  onClick: () => void runAction('start'),
                  title:
                    'Start this task. It was created without being started so its attachments could be uploaded first.',
                },
                menu.includes('retry') && {
                  key: 'retry',
                  label: headerRecovery?.label ?? 'Retry',
                  // Keyed on the ACTION, never on the label — that string is generated
                  // prose ("Resume (keep 8 of 9 terminals)") and rewording it must not
                  // silently change the icon.
                  icon: headerRecovery?.action === 'resume' ? Play : RefreshCw,
                  title: headerRecovery?.title,
                  onClick: () => {
                    if (headerRecovery)
                      void runStepAction(headerRecovery.step, headerRecovery.action);
                    else void runAction('retry');
                  },
                },
                // Pause/Resume: hold this task so the CLI concurrency goes to the others. No
                // confirm() — nothing is killed and nothing is lost, so it is cheap to undo.
                menu.includes('resume') && {
                  key: 'resume',
                  label: 'Resume',
                  icon: Play,
                  onClick: () => void runAction('resume'),
                  title:
                    'Continue this task from where it stopped. It picks up within ~30 seconds.',
                },
                menu.includes('pause') && {
                  key: 'pause',
                  label: 'Pause',
                  icon: Pause,
                  onClick: () => void runAction('pause'),
                  title:
                    'Let the CLI run in flight finish, then hold the task so its subscription budget goes to your other tasks. Nothing is killed and the task stays open. The environment stays up, but another task may reclaim its runtime slot while this one is held.',
                },
                menu.includes('stop') && {
                  key: 'stop',
                  label: 'Stop',
                  icon: Square,
                  onClick: () => {
                    if (
                      confirm('Stop the running step? The task stays open so you can restart it.')
                    )
                      void stopActiveCli();
                  },
                  title:
                    'Stop the current step. Keeps the environment; the task stays open and restartable.',
                },
                recovery && {
                  key: 'resolve-restore',
                  label: 'Resolve database restore',
                  icon: RefreshCw,
                  onClick: openRecovery,
                },
                canRebuildDdev(steps) && {
                  key: 'rebuild-ddev',
                  label: 'Rebuild DDEV',
                  icon: RefreshCw,
                  danger: true,
                  onClick: () => setRebuildDdevOpen(true),
                },
                menu.includes('cancel') && {
                  key: 'cancel',
                  label: 'Cancel',
                  icon: Ban,
                  danger: true,
                  onClick: () => {
                    if (
                      confirm(
                        'Cancel this task? This stops the running step, tears down the environment, and ends the task.',
                      )
                    )
                      void runAction('cancel');
                  },
                },
              ]}
            />
            {!titleStripVisible && <TaskHistoryBell history={history} />}
          </div>
        </div>
        {pendingRestore && task.id === id && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-amber-300">
            <MarkdownView
              body={
                pendingRestore.rename
                  ? 'Pre-rename database restore pending.'
                  : recovery?.canKeepLive
                    ? (recovery.started
                        ? 'The database restore may not have finished, so the tables may be incomplete. '
                        : 'Database restore pending. ') +
                      'If the runner has tables, you can choose Keep the live database.'
                    : 'Database restore pending.'
              }
            />
            {pendingRestore.detachedVolume && (
              <MarkdownView
                body={`The pre-rename database is on Docker volume \`${pendingRestore.detachedVolume}\`.`}
              />
            )}
            {pendingRestore.snapshot && (
              <code className="break-all">{pendingRestore.snapshot}</code>
            )}
            {pendingRestore.refusal?.reason && (
              <div role="alert">
                <MarkdownView
                  body={`Last recovery request refused. ${pendingRestore.refusal.message}`}
                />
              </div>
            )}
            {recovery && (
              <Button size="sm" variant="secondary" onClick={openRecovery}>
                Resolve database restore
              </Button>
            )}
          </div>
        )}
        {rebuildDdevNotice && (
          <div role="status" className="flex items-start gap-2">
            <MarkdownView body={rebuildDdevNotice} />
            <button
              type="button"
              aria-label="Dismiss DDEV rebuild notice"
              className="shrink-0 text-sm text-neutral-400 underline"
              onClick={() => setRebuildDdevNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}
        {renameError && <p className="mt-1 text-xs text-red-400">{renameError}</p>}
        {task.description && <TaskDescription text={task.description} />}
        {task.status === 'failed' && task.errorMessage && (
          <p className="text-sm text-red-400">Error: {task.errorMessage}</p>
        )}
        {stopNote && <p className="text-sm text-red-400">{stopNote.text}</p>}
        {/* Amber, not red: a mismatch is a fact worth seeing, not a failure. Some are
            benign (an alias resolving to a dated snapshot); the one that matters is an
            endpoint quietly serving a different model than the one configured. The
            visibility rule lives in modelIdentityBanner (lib/step-banners), gated on the
            structural `match` field rather than re-compared here. */}
        {modelIdentityBanner(task.modelIdentity) && (
          <p className="mt-1 text-sm text-amber-400">
            {modelIdentityBanner(task.modelIdentity)!.text}
          </p>
        )}
        {parentTask && (
          <p className="mt-1 text-sm text-neutral-400">
            Parent task:{' '}
            <Link
              href={`/tasks/${parentTask.id}`}
              onClick={() =>
                rememberTaskOrigin(`/tasks/${parentTask.id}`, taskTitleOrigin(id, task.title))
              }
              className="text-indigo-400 underline"
            >
              {parentTask.title}
            </Link>
          </p>
        )}
        {childTasks.length > 0 && (
          <div className="mt-1 text-sm text-neutral-400">
            Linked bug fixes ({childTasks.length}):
            <ul className="mt-0.5 flex flex-col gap-1">
              {childTasks.map((ct) => (
                <li key={ct.id} className="flex items-center gap-2">
                  <Link
                    href={`/tasks/${ct.id}`}
                    onClick={() =>
                      rememberTaskOrigin(`/tasks/${ct.id}`, taskTitleOrigin(id, task.title))
                    }
                    className="text-indigo-400 underline"
                  >
                    {ct.title}
                  </Link>
                  <Badge variant={taskStatusVariant(ct.status)}>{ct.status}</Badge>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* The 2s refresh is failing but the task below is still on screen: say so
          rather than hide it, since every timer keeps ticking on data that has
          stopped arriving. Clears itself on the first tick that succeeds. */}
      {error && (
        <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          Live updates stopped: {error}
        </div>
      )}

      {actionError && (
        <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {actionError}
          {actionBlockerId && (
            <Link
              href={`/tasks/${actionBlockerId}`}
              onClick={() =>
                rememberTaskOrigin(`/tasks/${actionBlockerId}`, taskTitleOrigin(id, task.title))
              }
              className="ml-2 underline"
            >
              Open the blocking task
            </Link>
          )}
        </div>
      )}

      <TaskActionNotice notice={actionNotice} />

      {deadNote && <DeadTaskBanner text={deadNote.text} />}

      {taskNotStarted(task) && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-md border border-amber-500/50 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
        >
          <p className="min-w-0 flex-1">
            <span className="font-semibold">{notStartedBanner.lead}</span> {notStartedBanner.detail}
          </p>
          <Button size="sm" onClick={() => void runAction('start')}>
            <Play className="h-4 w-4" aria-hidden="true" />
            Start
          </Button>
        </div>
      )}

      {/* Task-scoped hold. The GLOBAL pause has its own app-wide banner, so it is not
          repeated here — this one means this task was paused, by you or by an administrator. */}
      {badgeKind === 'paused' && task.pausedAt && (
        <div className="rounded-md border border-amber-500/50 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          <span className="font-semibold">{pausedByLabel(task)}</span> since{' '}
          {new Date(task.pausedAt).toLocaleString()}. Any CLI run that was already in flight
          finishes, and nothing new starts — the concurrency goes to your other tasks. The
          environment stays up, though another task may reclaim its runtime slot while this one is
          held. {pausedResumeHint(task)}
        </div>
      )}

      <TaskBudgetPanel
        key={`budget:${task.id}`}
        taskId={task.id}
        status={task.status}
        budgetParkedAt={task.budgetParkedAt}
        deadAt={task.deadAt}
        budget={task.budget}
        onSaved={() => void reload()}
      />

      {task.prUrl && (
        <PrStatusPanel
          taskId={task.id}
          provider={task.prProvider}
          url={task.prUrl}
          number={task.prNumber}
          state={task.prState}
          mergedAt={task.prMergedAt}
          finalizeMode={task.prFinalizeMode}
          pollError={task.prPollError}
          reopenable={task.status === 'waiting_pr'}
        />
      )}

      <div className="flex flex-wrap gap-2 border-b border-neutral-800">
        <TabButton active={tab === 'steps'} onClick={() => setTab('steps')}>
          Steps
        </TabButton>
        <TabButton active={tab === 'integrations'} onClick={() => setTab('integrations')}>
          Integrations
        </TabButton>
        <TabButton active={tab === 'clis'} onClick={() => setTab('clis')}>
          CLIs
        </TabButton>
        <TabButton
          active={tab === 'editor'}
          onClick={() => setTab('editor')}
          disabled={editorDisabled}
        >
          Editor
        </TabButton>
        <TabButton active={tab === 'terminal'} onClick={() => setTab('terminal')}>
          Terminal
        </TabButton>
        <TabButton active={tab === 'activity'} onClick={() => setTab('activity')}>
          Activity
        </TabButton>
        <TabButton active={tab === 'attachments'} onClick={() => setTab('attachments')}>
          Attachments
        </TabButton>
        {taskTabs.map((item) => (
          <TabButton key={item.key} active={tab === item.key} onClick={() => setTab(item.key)}>
            {item.label}
          </TabButton>
        ))}
      </div>

      {selectedModuleTab && (
        <ModuleTaskTabPanel
          key={`${task.id}:${selectedModuleTab.key}`}
          taskId={task.id}
          tab={selectedModuleTab}
        />
      )}

      {tab === 'integrations' && task.id === id && (
        <TaskIntegrations taskId={task.id} status={task.status} dead={taskDead} />
      )}

      {tab === 'steps' && task.id === id && (
        <TaskClaims
          key={task.id}
          taskId={task.id}
          onProceed={reload}
          // pauseLocked marks only an administrator's lock; pausedAt is the pause itself.
          paused={globalPaused || task.pauseLocked === true || task.pausedAt != null}
          liveStep={
            steps.find((s) => s.stepId === task.currentStepId && s.round === task.currentRound) ??
            null
          }
          active={!task.deadAt && !['completed', 'cancelled', 'failed'].includes(task.status)}
        />
      )}

      {/* The card actions act on the route's task, so another task's cards must not stay up. */}
      {tab === 'steps' && task.id === id && (
        <div ref={stepsContainerRef} className="flex flex-col gap-3">
          {steps.length === 0 && !taskFinished && (
            <div className="text-sm text-neutral-500">{noStepsMessage(task)}</div>
          )}
          <StepPortView
            keepListVisible
            hasSteps={steps.length > 0}
            request={{
              path: `/tasks/${id}/ports`,
              revision: `${task.executionPath}:${steps.map((step) => step.stepId).join()}`,
            }}
            executionPath={task.executionPath}
          >
            {steps.map((step) => {
              // Re-entry rounds: the same stepId recurs once per round (round 0 = the
              // original pass). Mark the start of each round > 0 group with a kind-aware
              // header (spec revision vs fix loop) computed in roundLabels.byStepId.
              const loopHeader = roundLabels.byStepId.get(step.id) ?? null;
              // Steps below the frontier get reset + re-run on any at-or-before retry, so
              // they hide their own action buttons (see frontierKey).
              const isDownstreamOfActive =
                frontierKey != null && isAfterFrontier(step, frontierKey);
              // The mirror: a step the run has already moved PAST. It keeps Retry (which resets
              // it and everything after it, so the task ends up on one coherent frontier) but
              // must not offer Resume — resume flips this row back to `running` without standing
              // down the row the task is actually on, leaving two live steps for the
              // other-step-active guard to refuse. Reachable in the wild because a fan-out step
              // DEGRADES to `done` when a terminal dies, so the task advances past a step that
              // still has something worth re-running.
              const isPastStep = frontierKey != null && isBeforeFrontier(step, frontierKey);
              return (
                <div key={step.id} data-step-id={step.id} className="scroll-mt-16">
                  {loopHeader && (
                    <div className="mb-2 mt-5 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-amber-400/80">
                      <span className="h-px flex-1 bg-amber-400/20" />
                      {loopHeader}
                      <span className="h-px flex-1 bg-amber-400/20" />
                    </div>
                  )}
                  {/* currentStep: the step the run is parked on — auto-continue is
                  only offered there; passed steps can't be auto-continued. */}
                  <StepCard
                    step={step}
                    isDownstreamOfActive={isDownstreamOfActive}
                    isPastStep={isPastStep}
                    taskId={task.id}
                    taskStatus={task.status}
                    onResolveRestore={recovery?.stepRowId === step.id ? openRecovery : undefined}
                    taskDead={taskDead}
                    repositoryDeleted={taskRepositoryDeleted(task)}
                    pauseLocked={task.pauseLocked === true}
                    taskCompletedAt={taskStoppedAt(task)}
                    taskRepositoryId={task.repositoryId}
                    userActiveDisplayMs={
                      (userActive.activeStepId === step.id
                        ? userActive.displayMs
                        : step.userActiveMs) + step.carriedUserActiveMs
                    }
                    submitting={submittingRowId === step.id}
                    submitError={submitErrorFor(submitError, step.id)}
                    onSubmit={(values) => cardActionsRef.current!.submitStep(step, values)}
                    actionBusy={stepActionBusy === step.stepId}
                    actionError={
                      stepActionError?.stepId === step.stepId ? stepActionError.message : null
                    }
                    onAction={(action, opts) =>
                      cardActionsRef.current!.runStepAction(step, action, opts)
                    }
                    onRetryStep={(sid) => cardActionsRef.current!.retryStepById(sid)}
                    canStop={taskCanStop(task, {
                      stepRunning: step.status === 'running' || step.status === 'waiting_cli',
                      currentStepStatus: step.id === pointedStep?.id ? step.status : null,
                    })}
                    onStop={() => void cardActionsRef.current!.stopActiveCli()}
                    onCliLogin={() => cardActionsRef.current!.openCliLoginForStep(step)}
                    providers={providers}
                    providerRestrictions={task.cliProviderRestrictions}
                    taskCliProviderId={task.cliProviderId ?? null}
                    fallbackProviderId={taskEffectiveCliProviderId}
                    cliBusy={stepProviderBusy === step.stepId}
                    cliError={
                      stepProviderError?.stepId === step.stepId ? stepProviderError.message : null
                    }
                    onChangeCli={(cliProviderId, role, effortLevel, remember) =>
                      cardActionsRef.current!.changeStepProvider(
                        step.stepId,
                        cliProviderId,
                        role,
                        step.round,
                        effortLevel,
                        remember,
                      )
                    }
                    autoContinue={task.autoContinue}
                    autoContinueBusy={autoContinueBusy}
                    showAutoContinue={step.id === currentStep?.id}
                    onToggleAutoContinue={() => void cardActionsRef.current!.toggleAutoContinue()}
                  />
                </div>
              );
            })}
          </StepPortView>
          <TaskTotalTime
            task={task}
            testChecks={testChecks}
            steps={steps}
            userActive={userActive}
            providerBreakdown={providerBreakdown}
            costDisplay={costDisplay}
          />
          {/* Keyed on runs or logged calls having happened, not on the task clock: the panel is about what the
              runs used, and a task row can carry attributed invocations without a startedAt
              (the e2e fixtures do), while a started task with no run yet has nothing to show. */}
          {showsToolUsage(steps, loggedCallCount) && (
            <PersistedDetails
              lazy
              persistKey={`task-ui:${task.id}:tool-usage`}
              className="rounded-md border border-neutral-800 bg-neutral-950/60"
              summaryClassName="cursor-pointer select-none px-3 py-2 text-sm text-neutral-200 marker:text-neutral-500 hover:bg-neutral-900"
              summary={<span className="font-medium">Agents, skills and tools used</span>}
            >
              <div className="border-t border-neutral-800 p-3">
                <TaskToolUsagePanel
                  taskId={task.id}
                  taskCompletedAt={task.completedAt ?? null}
                  loggedCallCount={loggedCallCount}
                  runningCallCount={runningCallCount}
                  finishedRunsRevision={finishedRunsRevision}
                />
              </div>
            </PersistedDetails>
          )}
          {task.status === 'completed' && promotedDraftCount > 0 && (
            <div className="flex justify-center pt-2">
              <LinkButton href={`/settings/global-kb?status=draft&sourceTaskId=${task.id}`}>
                Review {promotedDraftCount} global KB draft{promotedDraftCount === 1 ? '' : 's'} you
                promoted →
              </LinkButton>
            </div>
          )}
          {isPlanTask && task.status === 'completed' && task.repositoryId && planNodeCount > 0 && (
            <div className="flex justify-center pt-2">
              <LinkButton href={`/repos/${task.repositoryId}/plan`}>
                Continue to the plan →
              </LinkButton>
            </div>
          )}
          {isUpgradeTask && task.status === 'completed' && (
            <div className="flex justify-center pt-2">
              <LinkButton href="/repos">Back to repositories</LinkButton>
            </div>
          )}
          {deadNote && <DeadTaskBanner text={deadNote.text} />}
          {taskFinished && (
            <div
              role="status"
              className={`flex items-start gap-3 rounded-md border px-4 py-4 ${
                task.status === 'completed'
                  ? 'border-emerald-800 bg-emerald-950/40 text-emerald-300'
                  : 'border-red-900 bg-red-950/40 text-red-300'
              }`}
            >
              {task.status === 'completed' ? (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
              ) : (
                <Ban className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
              )}
              <div className="flex min-w-0 flex-col gap-1">
                <h2 className="text-sm font-semibold">
                  {task.status === 'completed' ? 'Task completed' : 'Task cancelled'}
                </h2>
                <InlineMarkdown
                  className="text-sm"
                  body={
                    task.status === 'completed'
                      ? 'This task has finished.'
                      : 'This task has ended. No further steps will run.'
                  }
                />
                {task.completedAt && (
                  <time dateTime={task.completedAt} className="text-xs opacity-80">
                    {new Date(task.completedAt).toLocaleString()}
                  </time>
                )}
              </div>
            </div>
          )}
          {task.status === 'cancelled' && (
            <TaskLeftMergeBanner taskId={id} taskStatus={task.status} ownerId={task.userId} />
          )}
        </div>
      )}

      {tab === 'clis' && (
        <div className="flex flex-col gap-3">
          <SummaryCliCard
            providers={providers}
            providerRestrictions={task.cliProviderRestrictions}
            summaryCliProviderId={task.summaryCliProviderId ?? null}
            summaryLlmEnabled={task.summaryLlmEnabled ?? true}
            busy={summaryCliBusy}
            error={summaryCliError}
            onChange={changeSummaryCli}
          />
          <UpcomingCliPanel
            steps={upcomingCliSteps}
            providers={providers}
            providerRestrictions={task.cliProviderRestrictions}
            taskCliProviderId={task.cliProviderId ?? null}
            fallbackProviderId={taskEffectiveCliProviderId}
            busyStepId={stepProviderBusy}
            error={stepProviderError}
            disabled={task.status === 'cancelled' || task.status === 'completed' || taskDead}
            onChangeCli={(stepId, cliProviderId, role, effortLevel, remember) =>
              changeStepProvider(stepId, cliProviderId, role, 0, effortLevel, remember)
            }
          />
        </div>
      )}

      {tab === 'editor' && !editorDisabled && <EditorTab taskId={id} />}

      {tab === 'attachments' && (
        <AttachmentsPanel
          taskId={id}
          taskEnded={taskEnded}
          unavailableNote={
            task.repository
              ? attachmentUnavailableNote(task.repository)
              : task.repositoryId
                ? null
                : 'This task has no repository, so files cannot be attached.'
          }
        />
      )}

      {tab === 'terminal' && task.id === id && (
        <TerminalTab
          taskId={id}
          disabled={terminalDisabled}
          disabledReason={terminalDisabledReason}
          repositoryId={task.repositoryId}
          repositoryName={task.repository?.name ?? null}
          providers={providers}
          selectedCliProviderId={terminalCliProviderId}
          onSelectCliProvider={selectTerminalProvider}
          refreshProviders={refreshProviders}
        />
      )}

      {tab === 'activity' && (
        <div className="flex flex-col gap-2">
          {activity.hasOlder && (
            <Button
              variant="secondary"
              className="self-center"
              disabled={loadingOlderFor === activity.visit}
              onClick={() => void loadOlderEvents()}
            >
              Load older events
            </Button>
          )}
          {visibleActivityEvents.length === 0 && (
            <div className="text-sm text-neutral-500">No events yet.</div>
          )}
          {visibleActivityEvents.map((ev) => (
            <Card key={ev.id} className="flex flex-col gap-1 p-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-neutral-100">
                  {activityEventLabel(ev.eventType)}
                </span>
                <span className="text-xs text-neutral-500">
                  {new Date(ev.createdAt).toLocaleString()}
                </span>
              </div>
              {ev.eventType === 'repository.tooling_policy' &&
                task.repositoryId &&
                ev.payload &&
                toolingEventContextSchema.safeParse(ev.payload).success && (
                  <Link
                    className="text-sm text-indigo-300 hover:underline"
                    href={`/repos/${task.repositoryId}/tooling?toolingContext=${encodeURIComponent(ev.id)}&toolingFamily=${ev.payload.family}`}
                  >
                    Review repository tooling for this context
                  </Link>
                )}
              {ev.eventType === CLAIM_NEW_OVERLAP_EVENT && (
                <ClaimNewOverlapNote payload={ev.payload} />
              )}
              {ev.payload && (
                <pre className="overflow-auto rounded bg-neutral-950 p-2 text-[11px] text-neutral-400">
                  {JSON.stringify(ev.payload, null, 2)}
                </pre>
              )}
            </Card>
          ))}
        </div>
      )}

      <DdevRebuildDialog
        key={rebuildDdevOpen ? 'rebuild' : (resolveObligation ?? 'closed')}
        taskId={
          rebuildDdevOpen || (recovery && resolveObligation === recovery.obligationId) ? id : null
        }
        recovery={
          !rebuildDdevOpen && resolveObligation === recovery?.obligationId ? recovery : undefined
        }
        onClose={() => {
          setResolveObligation(null);
          setRebuildDdevOpen(false);
        }}
        onQueued={(notice, forTaskId) => {
          // The reply can arrive after the page moved to another task.
          if (forTaskId !== currentTaskId.current) return;
          setRebuildDdevOpen(false);
          setResolveObligation(null);
          void reload();
          setRebuildDdevNotice(notice);
        }}
      />
      <PostLoginRetryDialog
        stepId={pendingLoginRetry?.stepId ?? null}
        onClose={() => setPendingLoginRetry(null)}
        onRetry={confirmPostLoginRetry}
      />
    </div>
  );
}

/** Which CLI writes the per-step recap — FIRST in this tab and shown at ALL times.
 *
 *  It used to be settable only on the New Task form, so a task whose recap provider turned
 *  out to be wrong had no way back: MEASURED on 2026-09-13 a task's recap ran on amp, amp's
 *  session expired mid-run, and nothing in the product could repoint it.
 *
 *  Rendered OUTSIDE UpcomingCliPanel rather than as its first card, because that panel
 *  early-returns an empty state once every CLI step has started — which is exactly the late
 *  part of a run where someone reaches for this control.
 *
 *  Not gated on task status either. The column is read only by future recap dispatches, and a
 *  finished task's step can still be retried, so there is nothing here to protect from a
 *  cancelled or completed run. */
function SummaryCliCard({
  providers,
  providerRestrictions,
  summaryCliProviderId,
  summaryLlmEnabled,
  busy,
  error,
  onChange,
}: {
  providers: CliProvider[];
  providerRestrictions?: Record<string, CliProviderRestriction>;
  summaryCliProviderId: string | null;
  summaryLlmEnabled: boolean;
  busy: boolean;
  error: string | null;
  onChange: (patch: { summaryCliProviderId?: string | null; summaryLlmEnabled?: boolean }) => void;
}) {
  // Only enabled providers are OFFERED: maybeEnqueueStepSummary honors the choice only while
  // the provider is still enabled, and resolveDispatch merely ORDERS a preferred provider
  // first — so a disabled pick would silently run the recap somewhere else.
  const usable = providers.filter((p) => p.enabled);
  // The stored choice is still shown when its provider has since been disabled, as an option
  // nobody can select. Filtering it away leaves a controlled select whose value matches no
  // option, so the browser paints the first one — the card would say "inherit" while the row
  // still holds the disabled id, and re-enabling that provider would silently resume spending
  // on it. Naming it is what makes the mismatch fixable.
  const storedButDisabled =
    summaryCliProviderId && !usable.some((p) => p.id === summaryCliProviderId)
      ? (providers.find((p) => p.id === summaryCliProviderId) ?? null)
      : null;
  return (
    <Card className="flex flex-col gap-3 p-3">
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium text-neutral-200">Step summary CLI</span>
        <span className="text-xs text-neutral-500">
          Writes the &ldquo;What the agent did&rdquo; recap on each step. It reads nothing but the
          step&apos;s own output, so a cheap model is usually the right choice. Changeable at any
          time; it applies to every recap from the next one on.
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <select
          id="summary-cli-provider"
          aria-label="Step summary CLI"
          value={summaryCliProviderId ?? ''}
          // Usable while summaries are OFF on purpose. These are two separate requests, so
          // forcing "switch on, then repoint" dispatches any recap that finalizes in between
          // through the provider the user is trying to get away from.
          disabled={busy}
          onChange={(e) => onChange({ summaryCliProviderId: e.target.value || null })}
          className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {/* Empty value is a REAL choice — inherit the step's chain — not an unset placeholder.
              Named generically and NOT after the task's own CLI: an inherited recap resolves
              through resolvePreferredCli, where a saved per-step preference outranks
              tasks.cli_provider_id, so no single provider name is true for every step. */}
          <option value="">Inherit (each step&apos;s own CLI)</option>
          {storedButDisabled && (
            <option value={storedButDisabled.id} disabled>
              {storedButDisabled.label} — disabled, recaps fall back
            </option>
          )}
          {usable.map((p) => (
            <option
              key={p.id}
              value={p.id}
              disabled={providerRestrictions?.[p.id]?.code !== undefined}
              title={providerRestrictions?.[p.id]?.message}
            >
              {p.label}
              {providerRestrictions?.[p.id]?.code ? ' — unavailable for this environment' : ''}
            </option>
          ))}
        </select>
        <label
          className="flex items-center gap-2 text-sm text-neutral-300"
          title="Off skips the recap entirely: no prompt, no CLI call, no ledger entry. The step's own findings are still shown when it reports them."
        >
          <input
            type="checkbox"
            checked={summaryLlmEnabled}
            disabled={busy}
            onChange={(e) => onChange({ summaryLlmEnabled: e.target.checked })}
            className="h-3.5 w-3.5 rounded border-neutral-700 bg-neutral-950"
          />
          Write step summaries
        </label>
      </div>
      {error && <span className="text-[11px] text-red-400">{error}</span>}
    </Card>
  );
}

/** The CLIs tab: one picker per CLI step the run has not reached yet.
 *
 *  A step's CLI is normally chosen on its own card, but a card only exists once the step
 *  has a `task_steps` row — created when it runs or parks. A step that never pauses first
 *  (its form auto-submits, as 08a-browser-verify's does in automated mode, or it has no
 *  form and the task is on auto-continue) therefore went straight from "not started" to
 *  "running on the task default", with stopping the step as the only lever. This is that
 *  missing window: a choice is keyed (task, step, role) and the worker resolves it
 *  at dispatch, so a pick here lands on this task.
 *
 *  Over-lists rather than under-lists: a workflow task's execution path can drop some of
 *  these steps, and a choice for a step that never runs is inert. */
function UpcomingCliPanel({
  steps,
  providers,
  providerRestrictions,
  taskCliProviderId,
  fallbackProviderId,
  busyStepId,
  error,
  disabled,
  onChangeCli,
}: {
  steps: UpcomingCliStep[];
  providers: CliProvider[];
  providerRestrictions?: Record<string, CliProviderRestriction>;
  taskCliProviderId: string | null;
  fallbackProviderId: string | null;
  busyStepId: string | null;
  error: { stepId: string; message: string } | null;
  disabled: boolean;
  onChangeCli: (
    stepId: string,
    cliProviderId: string | null,
    role?: string,
    effortLevel?: string,
    remember?: boolean,
  ) => void;
}) {
  if (steps.length === 0) {
    return (
      <div className="text-sm text-neutral-500">
        No upcoming CLI steps — every step that runs an AI CLI has already started. Change a started
        step&apos;s CLI on its own card in the Steps tab.
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="text-xs text-neutral-500">
        CLI steps this task has not reached yet. Setting one here applies to this task, and to your
        later tasks too when you tick &ldquo;Also for my later tasks&rdquo;. Steps already started
        keep their picker on their own card. Some of these may not run — the execution path chosen
        at triage can skip them.
      </div>
      {steps.map((s) => (
        <Card key={s.stepId} className="flex flex-col gap-2 p-3">
          <div className="flex items-baseline gap-2">
            <span className="text-sm font-medium text-neutral-200">{s.title}</span>
            <span className="font-mono text-[11px] text-neutral-600">{s.stepId}</span>
          </div>
          <CliPickerGrid
            providers={providers}
            providerRestrictions={providerRestrictions}
            idPrefix={`upcoming-cli-${s.stepId}`}
            roles={s.cliRoles}
            seats={s.miningSeats}
            defaultProviderId={
              s.roundCliUnavailable
                ? (s.preferredCliProviderId ?? '')
                : (s.preferredCliProviderId ?? taskCliProviderId ?? '')
            }
            roundCliUnavailable={s.roundCliUnavailable}
            defaultEffortLevel={s.preferredEffortLevel}
            roleProviders={s.cliRoleProviders}
            roleEfforts={s.cliRoleEfforts}
            seatProviders={s.miningSeatProviders}
            seatEfforts={s.miningSeatEfforts}
            taskCliProviderId={taskCliProviderId}
            fallbackProviderId={fallbackProviderId}
            locked={disabled}
            busy={busyStepId === s.stepId}
            onChange={(cliProviderId, role, effortLevel, remember) =>
              onChangeCli(s.stepId, cliProviderId, role, effortLevel, remember)
            }
          />
          {error?.stepId === s.stepId && (
            <span className="text-[11px] text-red-400">{error.message}</span>
          )}
        </Card>
      ))}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
  disabled,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`border-b-2 px-3 pb-2 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        active
          ? 'border-indigo-500 text-neutral-100'
          : 'border-transparent text-neutral-500 hover:text-neutral-300'
      }`}
    >
      {children}
    </button>
  );
}

interface TerminalTabProps {
  taskId: string;
  disabled: boolean;
  disabledReason: 'ended' | 'preparing';
  repositoryId: string | null;
  repositoryName: string | null;
  providers: CliProvider[];
  selectedCliProviderId: string | null;
  onSelectCliProvider: (id: string) => void;
  refreshProviders: () => Promise<void>;
}

function TerminalTab({
  taskId,
  disabled,
  disabledReason,
  repositoryId,
  repositoryName,
  providers,
  selectedCliProviderId,
  onSelectCliProvider,
  refreshProviders,
}: TerminalTabProps) {
  // A stale list can start a container that the entry refresh immediately replaces.
  const [ready, setReady] = useState(false);
  useEffect(
    () => waitForTerminalProviders(refreshProviders, () => setReady(true)),
    [refreshProviders],
  );

  const usableProviders = providers.filter((p) => p.enabled);
  const selected =
    ready && !disabled ? usableProviders.find((p) => p.id === selectedCliProviderId) : undefined;
  // Keep the explanation outside the shell, whose connection state resets on a switch.
  const previousShell = useRef<CliProvider | undefined>(undefined);
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  useEffect(() => {
    const previous = previousShell.current;
    previousShell.current = selected;
    if (previous?.id === selected?.id) return;
    if (selected) onSelectCliProvider(selected.id);
    const prior = providers.find((p) => p.id === previous?.id);
    setFallbackReason(
      previous && selected && !prior?.enabled
        ? `${previous.label} ${prior ? 'was disabled' : 'is no longer available'}.`
        : null,
    );
  }, [selected, providers, onSelectCliProvider]);

  if (disabled) {
    return (
      <ShellUnavailable
        reason={disabledReason}
        repositoryId={repositoryId ?? undefined}
        repositoryName={repositoryName}
      />
    );
  }

  if (!ready) return <div className="text-sm text-neutral-400">Loading CLI providers…</div>;

  if (usableProviders.length === 0) {
    return (
      <Card className="p-4 text-sm text-neutral-400">
        {providers.length > 0
          ? 'Every CLI provider is disabled. Enable one in '
          : 'No CLI providers configured. Add one in '}
        <Link href="/cli-providers" className="text-indigo-400 underline">
          Settings → CLI providers
        </Link>{' '}
        to launch a shell.
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs text-neutral-400">
          CLI environment
          <select
            value={selectedCliProviderId ?? ''}
            onFocus={refreshProviders}
            onPointerDown={(event) => {
              // An already focused picker won't fire another focus event on reopen.
              if (event.currentTarget === document.activeElement) void refreshProviders();
            }}
            onChange={(e) => onSelectCliProvider(e.target.value)}
            className="rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-sm text-neutral-100"
          >
            {usableProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} ({p.name})
              </option>
            ))}
          </select>
        </label>
        <span className="text-[10px] text-neutral-500">
          Shell runs inside the same sandbox image used for CLI execs. Git commands that write
          (commit, checkout) fail here.
        </span>
      </div>
      {fallbackReason && selected && (
        <p role="status" className="text-xs text-amber-400">
          {fallbackReason} Now showing {selected.label}.
        </p>
      )}
      {selected && (
        <InteractiveShell
          taskId={taskId}
          cliProviderId={selected.id}
          onProviderDisabled={refreshProviders}
        />
      )}
    </div>
  );
}

interface StepCardProps {
  step: TaskStep;
  /** True when this step runs AFTER the frontier (active/failed) step in run order.
   *  Such steps are pending and get reset + re-run on any at-or-before retry, so their
   *  per-step action buttons (Retry / Stop / Skip / ...) are hidden. */
  isDownstreamOfActive: boolean;
  /** The run has already moved past this step. Suppresses Resume; Retry stays. */
  isPastStep: boolean;
  taskId: string;
  taskStatus: TaskStatus;
  /** Dead (see isTaskDead): nothing runs on it, so the card offers no way to advance it. */
  onResolveRestore?: () => void;
  taskDead: boolean;
  repositoryDeleted?: boolean;
  /** An administrator's pause the viewer cannot lift: no copy on the card may tell them to resume. */
  pauseLocked: boolean;
  /** Caps step timers when the task ended without the step itself ending. */
  taskCompletedAt: string | null;
  taskRepositoryId: string | null;
  /** Live display total of this step's user-active time (committed + pending
   *  for the active step; the plain server value for the rest). */
  userActiveDisplayMs: number;
  submitting: boolean;
  submitError: string | null;
  onSubmit: (values: FormValues) => Promise<void>;
  actionBusy: boolean;
  actionError: string | null;
  onAction: (
    action: StepAction,
    opts?: { overrideLocalModel?: boolean; timeoutMinutes?: number },
  ) => Promise<void>;
  onCliLogin: () => void;
  providers: CliProvider[];
  providerRestrictions?: Record<string, CliProviderRestriction>;
  /** Task-level fallback when this step has no per-step preference set. */
  taskCliProviderId: string | null;
  fallbackProviderId: string | null;
  cliBusy: boolean;
  cliError: string | null;
  onChangeCli: (
    cliProviderId: string | null,
    role?: string,
    effortLevel?: string,
    remember?: boolean,
  ) => Promise<void>;
  /** Task-level auto-continue flag, shown as a checkbox on the CURRENT step
   *  card only (passed steps can't be auto-continued anymore). */
  autoContinue: boolean;
  autoContinueBusy: boolean;
  showAutoContinue: boolean;
  onToggleAutoContinue: () => void;
  /** Retry an arbitrary step by id (not just this card's own step). Used by the
   *  03c review card to re-run the previous business-requirements step. */
  onRetryStep: (stepId: string) => Promise<void>;
  /** Shared Stop predicate evaluated for this row and the task pointer. */
  canStop: boolean;
  /** Stop this step without re-running it. Same effect as the header Stop. */
  onStop: () => void;
}

const ACTIONABLE_STATUSES: ReadonlySet<StepStatus> = new Set([
  'pending',
  'waiting_form',
  'waiting_cli',
  'running',
  'failed',
]);

const RETRYABLE_STEP_STATUSES: ReadonlySet<StepStatus> = new Set([
  'pending',
  'running',
  'waiting_form',
  'waiting_cli',
  'done',
  'failed',
  'skipped',
]);

// Retain the task-page contract; the shared hook owns activity and delivery.
function useUserActiveTimer(
  taskId: string,
  activeWaitingStepId: string | null,
  baseMs: number,
): { activeStepId: string | null; displayMs: number } {
  const sink = useCallback(
    (deltaMs: number) => {
      if (activeWaitingStepId) postUserActive(taskId, activeWaitingStepId, deltaMs);
    },
    [taskId, activeWaitingStepId],
  );
  const displayMs = useActiveTime({
    enabled: activeWaitingStepId !== null,
    pending: false,
    contentKey: activeWaitingStepId,
    sink,
    baseMs,
  });
  return { activeStepId: activeWaitingStepId, displayMs };
}

// Per-step ACTIVE-work timer: wall-clock since start minus idle (time spent
// waiting for user input). While the step is in waiting_form the open wait is
// subtracted live, which freezes the displayed value; it resumes ticking once
// the form is submitted. Fixed once the step ends, nothing before it starts.
// Only the in-progress card re-renders each second via its own interval.
// A cancelled/failed task can leave its open step without endedAt — the task's
// completedAt then caps the timer so it stops ticking.
function StepDuration({
  startedAt,
  endedAt,
  idleMs,
  waitingStartedAt,
  status,
  taskCompletedAt,
  carriedWorkMs,
}: {
  startedAt: string | null;
  endedAt: string | null;
  idleMs: number;
  waitingStartedAt: string | null;
  status: StepStatus;
  taskCompletedAt: string | null;
  /** Work (ms) from prior runs of this step, added on top of the current run so a
   *  retried step shows its full work, not just the latest attempt. */
  carriedWorkMs: number;
}) {
  const stepEndedAt = endedAt ?? taskCompletedAt;
  const ticking = !!startedAt && !stepEndedAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  if (!startedAt) return null;
  // Reuse the shared effort math so this per-step timer freezes on the SAME waits
  // the totals do: a waiting_form gate AND a waiting_cli park (queued for a CLI
  // slot / rate-limited — waitingStartedAt set, no agent running). Inlining the
  // formula here is what let it drift and tick through a queue park while the
  // totals correctly paused. carriedWorkMs is added on top (prior runs of a retry).
  const { workMs: liveWorkMs } = computeStepContribution(
    { startedAt, endedAt: stepEndedAt, idleMs, userActiveMs: 0, waitingStartedAt, status },
    now,
  );
  const workMs = liveWorkMs + carriedWorkMs;
  const parkedForm = !stepEndedAt && status === 'waiting_form' && !!waitingStartedAt;
  const parkedCli = !stepEndedAt && status === 'waiting_cli' && !!waitingStartedAt;
  const color = stepEndedAt
    ? 'text-neutral-500'
    : parkedForm
      ? 'text-amber-300'
      : parkedCli
        ? 'text-neutral-400'
        : 'text-indigo-300';
  return (
    <span
      className={`font-mono text-xs ${color}`}
      title={
        stepEndedAt
          ? 'Active work time'
          : parkedForm
            ? 'Work time (paused — waiting for input)'
            : parkedCli
              ? 'Work time (paused — queued for a CLI slot)'
              : 'Active work so far'
      }
    >
      {formatDuration(workMs)}
      {parkedForm ? ' (waiting)' : parkedCli ? ' (queued)' : ''}
    </span>
  );
}

// Per-step "user active time": the time you actively spent on this step (tab
// visible, window focused, and recently present) while it waited for input. Hidden when zero so it
// only appears on steps that actually gated on you.
function UserActiveDuration({ ms }: { ms: number }) {
  if (ms < 1000) return null;
  return (
    <span
      className="font-mono text-xs text-emerald-300"
      title="Your active time while this step waited for input, with a reading allowance of 1–5 minutes after input. Editor iframe focus counts for up to 15 minutes; longer editing may be undercounted."
    >
      user {formatDuration(ms)}
    </span>
  );
}

// Per-step CLI token usage: summed across the step's non-superseded invocations
// (reconciles with the per-invocation terminal panel). Hidden when the step ran
// no token-bearing CLI so deterministic steps stay clean.
function StepTokens({
  tokenUsage,
  throughput,
}: {
  tokenUsage: TaskStep['tokenUsage'];
  throughput: TaskStep['throughput'];
}) {
  if (!tokenUsage || tokenUsage.totalTokens <= 0) return null;
  const {
    inputTokens,
    outputTokens,
    outputUnknownRuns,
    totalTokens,
    cacheReadTokens,
    cacheCreationTokens,
    costUsd,
  } = tokenUsage;
  const title =
    `CLI tokens (provider-native, incl. any summary pass): in ${inputTokens.toLocaleString()} / out ${fullTokens(outputTokens, outputUnknownRuns ?? 0)} / total ${totalTokens.toLocaleString()}` +
    (outputTokens === null
      ? " (output unknown: not reported yet, or the run was killed before a turn's result; the total leaves it out)"
      : '') +
    (cacheReadTokens ? `, cache read ${cacheReadTokens.toLocaleString()}` : '') +
    (cacheCreationTokens ? `, cache write ${cacheCreationTokens.toLocaleString()}` : '') +
    (costUsd ? `, ~$${costUsd.toFixed(2)}` : '') +
    `. Output per model second ${formatTps(throughput.api.tps)} over ${throughput.api.n} runs` +
    `, per wall-clock second ${formatTps(throughput.wall.tps)} over ${throughput.wall.n} runs`;
  const rate =
    throughput.api.tps !== null
      ? `${formatTps(throughput.api.tps)} model`
      : throughput.wall.tps !== null
        ? `${formatTps(throughput.wall.tps)} wall`
        : null;
  return (
    <span className="font-mono text-xs text-sky-300" title={title}>
      {formatTokensAtLeast(totalTokens, outputUnknownRuns ?? 0)} tok{rate ? ` · ${rate}` : ''}
    </span>
  );
}

// Surface B: a historical stamp frozen when this step finished — context-window
// headroom plus the subscription allowance (5h / weekly / daily) remaining at that
// moment, so you can watch the allowance drop step by step. Mirrors the top header
// chip's look (mono text, vertical dividers, per-value colour, side padding); no
// reset time here — that lives only in the header. Each value is a bare percentage
// with its own hover title. Renders nothing on deterministic steps / when no usage
// data was captured.
function StepUsageStamp({ step }: { step: TaskStep }) {
  if (!showsStepUsageStamp(step)) return null;
  const parts: { key: string; remaining: number; title: string }[] = [];
  if (step.contextLeftPercent != null) {
    const tokens =
      step.contextTokens != null && step.contextWindowSize != null
        ? ` (${step.contextTokens.toLocaleString()} / ${step.contextWindowSize.toLocaleString()} prompt tokens${step.contextWindowEstimated ? ', window estimated' : ''})`
        : '';
    parts.push({
      key: 'ctx',
      remaining: step.contextLeftPercent,
      title: `Context window remaining when this step finished — ${step.contextLeftPercent}%${tokens}`,
    });
  }
  if (step.usageFiveHourPct != null) {
    const r = 100 - step.usageFiveHourPct;
    parts.push({
      key: '5h',
      remaining: r,
      title: `5-hour subscription allowance remaining when this step finished — ${r}%`,
    });
  }
  if (step.usageSevenDayPct != null) {
    const r = 100 - step.usageSevenDayPct;
    parts.push({
      key: 'wk',
      remaining: r,
      title: `Weekly subscription allowance remaining when this step finished — ${r}%`,
    });
  }
  if (step.usageDailyPct != null) {
    const r = 100 - step.usageDailyPct;
    parts.push({
      key: 'day',
      remaining: r,
      title: `Daily subscription allowance remaining when this step finished — ${r}%`,
    });
  }
  if (parts.length === 0 && step.compactedAtTokens == null) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 px-2 font-mono text-xs">
      {step.compactedAtTokens != null && (
        <span className="text-amber-400">
          compacted at {step.compactedAtTokens.toLocaleString()} tokens
        </span>
      )}
      {parts.map((p, i) => (
        <span key={p.key} className="flex items-center gap-1.5">
          {i > 0 && <span className="h-3 w-px bg-neutral-600" aria-hidden />}
          <span className={usageRemainingColor(p.remaining)} title={p.title}>
            {p.remaining}%
          </span>
        </span>
      ))}
    </span>
  );
}

// Task time summary: agent work, idle (time parked), your active time at
// gates, total effort, and wall clock. Shown live while the task runs (ticks each
// second) and frozen once it ends. Renders nothing until the task has started.
/** Live effort-vs-estimate chip for the fixed header (top-right). Owns its own
 *  1s tick — like TaskTotalTime — so only this chip re-renders each second, not
 *  the whole task page. Renders as soon as the task has started: against a pace
 *  budget when one exists, else as a bare effort timer, so a task nobody
 *  estimated still gets a clock in the header. Effort freezes when the task finishes or dies. */
function HeaderPaceChip({
  task,
  steps,
  userActive,
}: {
  task: Task;
  steps: TaskStep[];
  userActive: { activeStepId: string | null; displayMs: number };
}) {
  const ticking = !!task.startedAt && !taskStoppedAt(task);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  if (!task.startedAt) return null;
  const endMs = taskClockEndMs(task, now);
  const effortMs = liveEffortMs(steps, userActive, endMs);
  const confirmedHours = task.estimatedTimeHours ?? 0;
  // AI's current estimate (decimal hours). Zero on legacy tasks and on every task type
  // that never runs 00b-estimate (onboarding, onboarding_upgrade, run_app, kb_author,
  // plan_build, plan_chat, advisory).
  const aiEstHours = task.aiEstimatedTimeHours ?? 0;
  // Budget the pace is measured against: the confirmed estimate when one was set, else
  // the AI's current number — a task the user never estimated still gets a pace. With
  // neither, the chip degrades to a bare effort timer instead of disappearing.
  const budgetHours = confirmedHours > 0 ? confirmedHours : aiEstHours;
  const budgetMs = budgetHours * 3_600_000;
  const pct = budgetMs > 0 ? (effortMs / budgetMs) * 100 : 0;
  // Muted middle segment only when the AI number is not already the budget on the right.
  const aiSegmentMs = aiEstHours > 0 && confirmedHours > 0 ? aiEstHours * 3_600_000 : 0;
  const title =
    budgetMs <= 0
      ? 'Effort — agent work + your active time. No estimate set for this task.'
      : confirmedHours <= 0
        ? `Effort vs AI estimate — ${Math.round(pct)}% of the ${aiEstHours}h AI estimate (you set none)`
        : aiSegmentMs > 0
          ? `Effort / AI estimate / your estimate — ${Math.round(pct)}% of the ${confirmedHours}h estimate (AI predicted ${aiEstHours}h)`
          : `Effort vs estimate — ${Math.round(pct)}% of the ${confirmedHours}h estimate`;
  return (
    <span
      className={`ml-auto shrink-0 font-mono text-sm font-semibold ${
        budgetMs > 0 ? paceColorClass(pct) : 'text-neutral-300'
      }`}
      title={title}
    >
      {formatHoursMinutes(effortMs)}
      {budgetMs > 0 && (
        <>
          {' / '}
          {aiSegmentMs > 0 && (
            <span className="@max-md:hidden">
              <span className="text-neutral-400">{formatHoursMinutes(aiSegmentMs)}</span>
              {' / '}
            </span>
          )}
          <span className={confirmedHours > 0 ? undefined : 'text-neutral-400'}>
            {formatHoursMinutes(budgetMs)}
          </span>
        </>
      )}
    </span>
  );
}

/** How many meters the fixed title strip draws before collapsing the rest into "+N". The
 *  strip is ONE line that also carries the back link, the vote score, the title, up to four
 *  badges and the pace chip, and a full meter is ~250px (name + a 50px bar per window + its
 *  reset time). Two is what fits beside a readable title on a wide strip, the only one that
 *  shows the chip; the hidden ones keep their numbers in the "+N" tooltip. The page header
 *  applies the same cap for the same reason — it shares its row with the recovery buttons. */
const HEADER_METER_LIMIT = 2;

/**
 * Subscription usage chips: each window's REMAINING percentage for the CLIs the current
 * step runs on (used = vendor-reported; remaining = 100 - used, matching the vendor's own
 * "% left" view). Reads the page's one /usage-window poll (~60s); dims a stale reading. Each window is
 * coloured independently on its own remaining headroom.
 *
 * PLURAL because a fan-out step resolves a provider per SEAT — 08c-code-review can spend
 * three subscriptions at once. One meter per SUBSCRIPTION, never per provider row: the
 * grouping is selectMetersForProviderIds, shared with the task-list strip so the two
 * surfaces cannot disagree about what counts as one allowance or which reading speaks for
 * it. Renders nothing when none of the step's CLIs has a readable window and none of them
 * names a fault worth stating.
 */
function HeaderUsageChip({
  providerIds,
  providers,
  className = '',
}: {
  /** Every CLI this step will spend, from stepCliProviderIds — the step default plus each
   *  configured seat/role, already deduped. */
  providerIds: readonly string[];
  providers: CliProvider[];
  /** Extra classes for the chip's outer element. The strip's ml-auto centering is layout the
   *  STRIP owns, not the chip: the page header mounts the same chip inline, ahead of the
   *  Actions menu, where an ml-auto would open a gap between the two instead. */
  className?: string;
}) {
  const usage = useUsageWindow();
  const snapshots = usage?.snapshots ?? null;
  // Without it every provider row is its own allowance, so one Claude login backing a seat and
  // the step default would print two identical meters side by side.
  const allowanceKeys = usage?.alert?.allowanceKeys;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // Narrowing guard, not a duplicate of the resolver's own: the fault fallback below indexes
  // providerIds[0], and only this early return proves it exists to tsc.
  if (providerIds.length === 0) return null;
  const meters = selectMetersForProviderIds(providerIds, snapshots, allowanceKeys, providers);

  const rowOf = (providerId: string) => providers.find((p) => p.id === providerId) ?? null;
  /** Short CLI name for a chip, from the provider row where there is one — the snapshot's own
   *  name is the fallback for a row the list has not delivered yet. */
  const nameOf = (snap: UsageWindowSnapshot): string => {
    const row = rowOf(snap.providerId);
    const name = (row?.name ?? snap.providerName) as CliProviderName;
    return CLI_USAGE_LABEL[name] || row?.label || snap.providerName || 'CLI';
  };

  const chipClass = (tone: string) =>
    `flex shrink-0 items-center gap-1 px-2 font-mono text-xs font-semibold ${tone}`;

  const renderMeter = (m: StripMeter) => {
    const who = nameOf(m.snapshot);
    // Dead token: the numbers are gone and only a user action brings them back, so say so
    // here rather than leaving the slot blank on the page the user is already looking at.
    if (m.status === 'pending') {
      return (
        <UsagePendingChip
          key={m.allowanceKey}
          displayName={who}
          className={chipClass('text-neutral-400')}
        />
      );
    }
    if (m.status === 'needs_reconnect') {
      const row = rowOf(m.snapshot.providerId);
      return (
        <UsageReconnectAction
          key={m.allowanceKey}
          providerId={m.snapshot.providerId}
          providerName={(row?.name ?? m.snapshot.providerName) as CliProviderName}
          providerLabel={row?.label ?? null}
          displayName={who}
          className={chipClass('text-amber-400 hover:text-amber-300')}
          onRepaired={refreshUsageWindow}
        />
      );
    }
    const windows = usageWindowsOf(m.snapshot);
    if (windows.length === 0) return null;
    return (
      <span
        key={m.allowanceKey}
        className={`flex shrink-0 items-center gap-1.5 font-mono text-xs font-semibold ${
          m.snapshot.stale ? 'opacity-50' : ''
        }`}
        title={`${who} subscription usage — ${usageTooltip(windows, now)}${
          m.snapshot.stale ? '   (stale)' : ''
        }`}
      >
        <UsageBars name={who} windows={windows} now={now} />
      </span>
    );
  };

  if (meters.length === 0) {
    // Nothing readable for ANY of the step's CLIs. Name WHY for the primary one instead of
    // going blank: four unrelated situations (unmetered CLI, never polled, failed fetch,
    // vendor reported no window) used to share one identical blank, which read as the meter
    // breaking mid-run whenever the previous step's CLI had shown live bars.
    const primaryId = providerIds[0]!;
    const row = rowOf(primaryId);
    const state = resolveUsageChipState({
      providerId: primaryId,
      providerName: row?.name ?? null,
      providerEnabled: row?.enabled,
      providerAuthMode: row?.authMode,
      providerEnvVars: row?.envVars,
      providerCliArgs: row?.cliArgs,
      snapshots,
    });
    if (state.kind !== 'fault') return null;
    return (
      <UsageFaultChip
        fault={state.fault}
        displayName={(row?.name && CLI_USAGE_LABEL[row.name]) || row?.label || 'CLI'}
        className={`${className} ${chipClass(
          state.fault === 'not_connected'
            ? 'text-amber-400 hover:text-amber-300'
            : 'text-neutral-500',
        )}`}
      />
    );
  }

  // Repairs are drawn first and are never collapsed into the "+N": a dead token is the one
  // thing on this chip that needs a click, and every dead subscription the step spends counts,
  // not just its default one — a fan-out step whose SEAT token expired fails exactly as hard.
  // The cap applies to the readable meters, which are a summary and can afford to be hidden.
  const repairs = meters.filter((m) => m.status !== 'ok');
  const readable = meters.filter((m) => m.status === 'ok');
  const shown = readable.slice(0, HEADER_METER_LIMIT);
  const hidden = readable.slice(HEADER_METER_LIMIT);
  // Worst headroom a hidden meter has left, so "+N" carries the colour of the most depleted
  // thing it covers. The sort above is by allowance key — stable across polls, which is the
  // point, but arbitrary as an ordering — so without this a CLI at 3% could be invisible
  // purely because its name sorts late. A meter the vendor reported no window for counts as
  // 0 — it draws nothing, so "+N" is the only place it is represented at all.
  const worstOf = (m: StripMeter): number => {
    const pcts = usageWindowsOf(m.snapshot).map((x) => 100 - x.w.usedPct);
    return pcts.length === 0 ? 0 : Math.min(...pcts);
  };
  const hiddenLine = (m: StripMeter): string =>
    `${nameOf(m.snapshot)} — ${usageTooltip(usageWindowsOf(m.snapshot), now)}`;

  return (
    <span className={`flex shrink-0 items-center gap-4 ${className}`}>
      {repairs.map(renderMeter)}
      {shown.map(renderMeter)}
      {hidden.length > 0 && (
        <span
          className={`shrink-0 font-mono text-xs font-semibold ${usageRemainingColor(
            Math.min(...hidden.map(worstOf)),
          )}`}
          title={hidden.map(hiddenLine).join('   ·   ')}
        >
          +{hidden.length}
        </span>
      )}
    </span>
  );
}

function TaskTotalTime({
  task,
  testChecks,
  steps,
  userActive,
  providerBreakdown,
  costDisplay,
}: {
  task: Task;
  testChecks?: TaskDetailResponse['testChecks'];
  steps: TaskStep[];
  userActive: { activeStepId: string | null; displayMs: number };
  providerBreakdown: TaskProviderUsage[];
  costDisplay: CostDisplay;
}) {
  const ticking = !!task.startedAt && !taskStoppedAt(task);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  if (!task.startedAt) return null;
  const startMs = new Date(task.startedAt).getTime();
  const stoppedAt = taskStoppedAt(task);
  const endMs = taskClockEndMs(task, now);
  const wallMs = Math.max(0, endMs - startMs);
  // Work / idle / user from the shared helper (the same numbers the server sends
  // to the tasks listing). Work excludes idle waits and the gaps between steps;
  // idle is time spent parked, whether or not anyone was there; user is the focused subset of idle.
  // Effort = agent work + your active time — the real task effort, which
  // agent-only "work" undercounts. Open steps use endMs (now while running).
  // Override the active waiting step's stored user-active time with the live
  // local timer so "user" (and effort) tick each second at a gate instead of
  // lagging until the next server flush. idle + wall tick via the now state and
  // computeTaskTiming's open-wait handling; work correctly pauses at the gate.
  const liveSteps = userActive.activeStepId
    ? steps.map((s) =>
        s.id === userActive.activeStepId ? { ...s, userActiveMs: userActive.displayMs } : s,
      )
    : steps;
  const { workMs, idleMs, userActiveMs } = computeTaskTiming(liveSteps, endMs);
  const effortMs = workMs + userActiveMs;
  // CLI tokens summed across steps (the server already summed each step over its
  // non-superseded invocations), so this total equals the sum of the per-step
  // figures shown on the cards.
  const totalTokens = steps.reduce((sum, s) => sum + (s.tokenUsage?.totalTokens ?? 0), 0);
  const inputTokens = steps.reduce((sum, s) => sum + (s.tokenUsage?.inputTokens ?? 0), 0);
  const { output: outputTokens, unknownRuns: outputUnknownRuns } = sumStepOutputTokens(
    steps.map((s) => s.tokenUsage),
  );
  // Split the total: cached (cache read + write, re-used context) vs fresh in+out
  // (the genuinely new tokens). cached + fresh === total.
  const cachedTokens = steps.reduce(
    (sum, s) =>
      sum + (s.tokenUsage?.cacheReadTokens ?? 0) + (s.tokenUsage?.cacheCreationTokens ?? 0),
    0,
  );
  const freshTokens = inputTokens + (outputTokens ?? 0);
  // While running, show seconds even past 1h so the live values visibly tick:
  // the 1s interval advances them, but the compact h/m format hides sub-minute
  // changes (a multi-hour task looks frozen). Completed tasks stay compact.
  const fmt = (ms: number) => formatDuration(ms, { alwaysSeconds: !taskStoppedAt(task) });
  // Estimate-vs-effort verdict (only when the developer set an estimate and the
  // task has finished). Same effort basis + colour thresholds as the header chip.
  const showVerdict =
    !!task.completedAt && !!task.estimatedTimeHours && task.estimatedTimeHours > 0;
  const verdictEstimateMs = (task.estimatedTimeHours ?? 0) * 3_600_000;
  const verdictPct =
    showVerdict && verdictEstimateMs > 0 ? (effortMs / verdictEstimateMs) * 100 : 0;
  const verdictLabel =
    verdictPct <= 100
      ? 'On time / faster'
      : verdictPct <= 105
        ? 'Slightly over estimate'
        : 'Over estimate';
  // The AI's current estimate (possibly refined), shown alongside the confirmed one so its
  // accuracy vs actual effort is visible even when the user overrode it on the form.
  const aiEstimateHours = task.aiEstimatedTimeHours ?? null;
  const aiEstimateMs = (aiEstimateHours ?? 0) * 3_600_000;
  const aiVerdictPct = showVerdict && aiEstimateMs > 0 ? (effortMs / aiEstimateMs) * 100 : null;
  const aiLow = task.aiEstimateLowHours ?? null;
  const aiHigh = task.aiEstimateHighHours ?? null;
  // The subscription counterfactual: what the runs that were NOT billed per token would
  // have cost at list API rates. Kept apart from costUsd everywhere — it is money saved,
  // not money spent, and adding the two would report a total nobody was ever charged.
  const notionalCostUsd = providerBreakdown.reduce((sum, p) => sum + (p.notionalCostUsd || 0), 0);
  return (
    <>
      <Card className="flex items-center justify-between gap-3 py-3">
        <div className="flex flex-col">
          <span className="text-sm font-medium text-neutral-200">Total time</span>
          <span className="text-xs text-neutral-500">
            {new Date(task.startedAt).toLocaleString()} →{' '}
            {stoppedAt ? new Date(stoppedAt).toLocaleString() : '(running)'}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-6 gap-y-2">
          <div className="flex flex-col items-end">
            <span className="font-mono text-lg text-indigo-300">{fmt(workMs)}</span>
            <span className="text-[10px] uppercase tracking-wider text-neutral-500">work</span>
          </div>
          <TaskTestsTimeCell steps={liveSteps} nowMs={endMs} format={fmt} testChecks={testChecks} />
          <div className="flex flex-col items-end">
            <span className="font-mono text-lg text-amber-300">{fmt(idleMs)}</span>
            <span className="text-[10px] uppercase tracking-wider text-neutral-500">idle</span>
          </div>
          <div className="flex flex-col items-end">
            <span className="font-mono text-lg text-emerald-300">{fmt(userActiveMs)}</span>
            <span className="text-[10px] uppercase tracking-wider text-neutral-500">user</span>
          </div>
          <div className="flex flex-col items-end">
            <span className="font-mono text-lg font-semibold text-rose-300">{fmt(effortMs)}</span>
            <span
              className="text-[10px] uppercase tracking-wider text-rose-400/80"
              title="Agent work + your active time = real task effort"
            >
              effort
            </span>
          </div>
          <div className="flex flex-col items-end">
            <span className="font-mono text-lg text-neutral-100">{fmt(wallMs)}</span>
            <span className="text-[10px] uppercase tracking-wider text-neutral-500">
              wall clock
            </span>
          </div>
          {totalTokens > 0 && (
            <>
              <div className="flex flex-col items-end">
                <span
                  className="font-mono text-lg text-sky-300"
                  title={`CLI tokens (provider-native): in ${inputTokens.toLocaleString()} / out ${fullTokens(outputTokens, outputUnknownRuns)} / cache ${cachedTokens.toLocaleString()} / total ${fullTokens(totalTokens, outputUnknownRuns)}`}
                >
                  {formatTokensAtLeast(totalTokens, outputUnknownRuns)}
                </span>
                <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                  tokens
                </span>
              </div>
              <div className="flex flex-col items-end">
                <span
                  className="font-mono text-lg text-cyan-300"
                  title={`Cached tokens (cache read + cache write — re-used context): ${cachedTokens.toLocaleString()}`}
                >
                  {formatTokens(cachedTokens)}
                </span>
                <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                  cached
                </span>
              </div>
              <div className="flex flex-col items-end">
                <span
                  className="font-mono text-lg text-teal-300"
                  title={`Fresh tokens (input + output — genuinely new): ${fullTokens(freshTokens, outputUnknownRuns)}`}
                >
                  {formatTokensAtLeast(freshTokens, outputUnknownRuns)}
                </span>
                <span className="text-[10px] uppercase tracking-wider text-neutral-500">
                  in+out
                </span>
              </div>
            </>
          )}
        </div>
      </Card>
      {providerBreakdown.length > 0 && (
        <Card className="py-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-neutral-200">
              Tokens and spend by provider
            </span>
            <span className="text-[11px] text-neutral-500">
              {costDisplay.currency === 'USD'
                ? 'real spend only — a subscription plan and an unpriced model both show as no cost'
                : `shown in ${costDisplay.currency} at the ${costDisplay.approximate ? 'nearest known' : (costDisplay.rateDate ?? 'current')} ECB rate`}
            </span>
          </div>
          <div className="space-y-1">
            {providerBreakdown.map((p) => {
              const cache = p.cacheReadTokens + p.cacheCreationTokens;
              // Gate the money on whether a cost was actually established for THESE
              // invocations, not on the provider's static basis: a claude-binary wrapper
              // is 'estimate' yet now carries a real computed cost, and a metered CLI on
              // a subscription plan carries none. costUsd is already the billable total.
              const priced =
                p.costUsd > 0 || p.costSource === 'computed' || p.costSource === 'manual';
              return (
                <div
                  key={`${p.provider}-${p.costBasis}`}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs"
                  title={`${p.invocations} invocation(s) — input ${p.inputTokens.toLocaleString()} / output ${fullTokens(p.outputTokens, p.outputUnknownRuns)} / cache ${cache.toLocaleString()}`}
                >
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-neutral-200">{p.provider}</span>
                    <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-neutral-400">
                      {p.costBasis}
                    </span>
                    {p.unpricedInvocations > 0 && (
                      <span
                        className="rounded bg-amber-950/60 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-amber-300"
                        title={`${p.unpricedInvocations} invocation(s) could not be priced, so their cost is not included. A run killed before it reported its output is one reason. Check prompt-tier coverage and rates on the admin pricing page.`}
                      >
                        {p.unpricedInvocations} unpriced
                      </span>
                    )}
                  </span>
                  <span className="flex flex-wrap items-center gap-x-3 font-mono text-neutral-400">
                    <PromptTierUnknownList
                      tiers={p.unknownTierCosts ?? []}
                      total={p.unknownTierCount}
                      display={costDisplay}
                    />
                    <span>in {formatTokens(p.inputTokens)}</span>
                    <span>out {formatOutputTokens(p.outputTokens, p.outputUnknownRuns)}</span>
                    <span className="text-cyan-400/80">cache {formatTokens(cache)}</span>
                    <span
                      className={priced ? 'text-emerald-300' : 'text-neutral-600'}
                      title={describeCostSource(p.costSource, costDisplay, p.unpricedInvocations)}
                    >
                      {priced ? formatCost(p.costUsd, costDisplay) : '—'}
                    </span>
                    {p.notionalCostUsd > 0 && (
                      <span
                        className="text-neutral-500"
                        title={`Not spent. These invocations ran on a subscription or flat plan; at list API rates the same tokens would have cost ${formatCost(p.notionalCostUsd, costDisplay)}.`}
                      >
                        ~{formatCost(p.notionalCostUsd, costDisplay)} if API
                      </span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
          {notionalCostUsd > 0 && (
            <div className="mt-2 flex items-center justify-between gap-3 border-t border-neutral-800 pt-2 text-xs text-neutral-500">
              <span>Estimate if task used API pricing instead of subscription:</span>
              <span className="font-mono text-sm font-bold text-neutral-300">
                {formatCost(notionalCostUsd, costDisplay)}
              </span>
            </div>
          )}
        </Card>
      )}
      {showVerdict && (
        <Card className="flex items-center justify-between gap-3 py-3">
          <div className="flex flex-col">
            <span className="text-sm font-medium text-neutral-200">Estimate vs effort</span>
            <span className="text-xs text-neutral-500">
              Estimated {formatHoursMinutes(verdictEstimateMs)} · actual effort{' '}
              {formatHoursMinutes(effortMs)}
            </span>
            {aiEstimateHours != null && (
              <span className="text-xs text-neutral-500">
                AI predicted {formatHoursMinutes(aiEstimateMs)}
                {aiLow != null && aiHigh != null && (
                  <span className="text-neutral-500">
                    {' '}
                    ({aiLow}–{aiHigh}h)
                  </span>
                )}
                {aiVerdictPct != null && (
                  <span className={paceColorClass(aiVerdictPct)}>
                    {' '}
                    · {Math.round(aiVerdictPct)}% of actual
                  </span>
                )}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3">
            <span className={`font-mono text-lg font-semibold ${paceColorClass(verdictPct)}`}>
              {Math.round(verdictPct)}%
            </span>
            <span className={`text-sm font-medium ${paceColorClass(verdictPct)}`}>
              {verdictLabel}
            </span>
          </div>
        </Card>
      )}
    </>
  );
}

function StepCardImpl({
  step,
  isDownstreamOfActive,
  isPastStep,
  taskId,
  taskStatus,
  onResolveRestore,
  taskDead,
  repositoryDeleted = false,
  pauseLocked,
  taskCompletedAt,
  taskRepositoryId,
  userActiveDisplayMs,
  submitting,
  submitError,
  onSubmit,
  actionBusy,
  actionError,
  onAction,
  onRetryStep,
  onStop,
  canStop,
  onCliLogin,
  providers,
  providerRestrictions,
  taskCliProviderId,
  fallbackProviderId,
  cliBusy,
  cliError,
  onChangeCli,
  autoContinue,
  autoContinueBusy,
  showAutoContinue,
  onToggleAutoContinue,
}: StepCardProps) {
  // Per-task / per-step namespace for remembering this card's collapse/expand state
  // across reloads (the disclosures, the raw-output + RAG-stats toggles).
  const uiPrefix = `task-ui:${taskId}:${step.id}`;
  const [showOutput, setShowOutput] = usePersistedToggle(`${uiPrefix}:output`, false);
  const [showRagStats, setShowRagStats] = usePersistedToggle(`${uiPrefix}:ragstats`, false);
  const ragStats = stepRagStatsState(step);
  const schema = step.formSchema as FormSchema | null;
  const initialValues = (step.formValues as FormValues | null) ?? undefined;
  const taskCancelled = taskStatus === 'cancelled';
  // Whole task finished — used to drop live-runtime panels (e.g. the gate-2 VNC)
  // so they stop reconnecting against a torn-down runtime and spamming the console
  // with WebSocket 1006 errors.
  const taskEnded = taskCancelled || taskStatus === 'completed' || taskStatus === 'failed';
  // Banner visibility comes from the structural columns, never from the presence of the copy —
  // lib/step-banners is the single tested source of that rule.
  //
  // Global pause is one of those structural inputs: a parked step under pause is not waiting for
  // a machine slot, it is waiting for the switch, and its stored "Waiting for a free runtime
  // slot" line would otherwise promise a slot nothing is handing out. Cheap to read per card — the
  // hook shares ONE poller across every consumer on the page.
  const globalPaused = useGlobalPause();
  // A locked pause takes the same neutral copy: the stored per-task line tells the viewer to resume it.
  const park = parkBanner(step, { taskEnded, paused: globalPaused || pauseLocked, dead: taskDead });
  const failure = failureBanner(step, { taskStatus });
  const rejectedReply = rejectedReplyBanner(step);
  // The live browser/VNC needs a running task runtime; once the task is completed or
  // cancelled that runtime is torn down (cleanup/teardown), so hide the browser
  // panels entirely instead of letting them reconnect to nothing (WebSocket 1006
  // spam). Failed tasks keep theirs — the runtime may still be up for debugging.
  const runtimeTornDown = taskCancelled || taskStatus === 'completed';
  const showForm = !taskCancelled && step.status === 'waiting_form' && schema;
  // Remount the form on each new park (see nextFormPark), adjusting state during render.
  const [formPark, setFormPark] = useState(step.waitingStartedAt);
  const nextPark = nextFormPark(formPark, step.waitingStartedAt);
  if (nextPark !== formPark) setFormPark(nextPark);
  const panelCtx: PanelContext = {
    formOpen: !!showForm,
    runtimeTornDown,
    status: step.status,
    activeRole: step.activeRole,
    hasSchema: schema !== null,
  };
  const formHeaderPanels = resolveStepPanels(step.stepId, 'formHeader', panelCtx);
  const formBeforeFieldsPanels = resolveStepPanels(step.stepId, 'formBeforeFields', panelCtx);
  const cardFooterPanels = resolveStepPanels(step.stepId, 'cardFooter', panelCtx);
  const promptReply = promptStepReply(step.stepId, step.status, step.output);
  // Auto-skipped steps (shouldRun → false, or detect skipReason) have nothing
  // to retry — they were intentionally bypassed by the runner. Manually-skipped
  // steps remain retryable in case the user changed their mind.
  const isAutoSkipped = step.status === 'skipped' && !step.manuallySkipped;
  // A completed task has already run its tail steps — worktree-cleanup may have
  // merged + removed the worktree and deleted the branch, so re-running a step
  // against a missing workspace/branch would fail or churn the tail. Hide per-step
  // retry once the task is done (cancelled is excluded above; failed stays
  // retryable — that is the whole point of retry on a failed step).
  const canRetry =
    !repositoryDeleted &&
    !taskCancelled &&
    !taskDead &&
    taskStatus !== 'completed' &&
    (!isAutoSkipped || step.guardEntryRetryable) &&
    RETRYABLE_STEP_STATUSES.has(step.status);
  // No per-step action is possible once the task is terminally cancelled or
  // completed — there is nothing left to do on it, so every action button is
  // hidden. A FAILED task is deliberately excluded (canActOnStep stays true) so
  // its failed step keeps the available recovery actions. Gates the
  // whole action-button group below (the stepId label stays visible).
  const canActOnStep =
    !repositoryDeleted &&
    !taskCancelled &&
    !taskDead &&
    taskStatus !== 'completed' &&
    !isDownstreamOfActive;
  // Only steps that actually dispatch a CLI (llm | agentMining | dagExecute) get a
  // provider picker; deterministic steps never consume a per-step provider, so the
  // picker would be a dead control. usesCli comes from step_catalog.
  const showCliPicker =
    !taskCancelled && !taskDead && ACTIONABLE_STATUSES.has(step.status) && step.usesCli;
  // Deterministic actionable steps show a subtle note in place of the picker so
  // its absence reads as intentional rather than a bug.
  const showDeterministicNote =
    !taskCancelled && ACTIONABLE_STATUSES.has(step.status) && !step.usesCli;
  const cliPickerId = `cli-${step.stepId}`;
  // Per-step preference wins; otherwise fall back to the task default. Empty
  // string for "no preference" so the dropdown shows the (none) option.
  const effectiveCliProviderId = step.roundCliUnavailable
    ? (step.preferredCliProviderId ?? '')
    : (step.preferredCliProviderId ?? taskCliProviderId ?? '');
  // Per-step lock: only locked while THIS step is running/waiting on CLI.
  const cliLocked = step.status === 'running' || step.status === 'waiting_cli';
  // Multi-CLI alternating steps (cliRoles) count one user-facing round per N
  // passes (N = role count: review + correct = 2). Show rounds, not raw passes.
  const loopPassesPerRound = step.cliRoles?.length ?? 1;
  const iterBadgeLabel = iterationBadgeLabel(step);
  // Detect tooling step fields for inline connection test buttons
  const hasConnectionFields =
    showForm &&
    schema?.fields.some((f) => f.id === 'ragMode') &&
    schema?.fields.some((f) => f.id === 'ollamaUrl');

  // --- Per-repository dependency templates (env-replicate step 1 only) ----
  // Save the filled-in 01-declare-deps form as a named, repo-scoped template
  // and re-apply it on later runs to prefill all fields. The save controls
  // (checkbox + name) are deliberately page-local state — they must never
  // enter FormValues, which the submit route persists verbatim.
  // Steps whose form can be saved/applied as a named, repo-scoped template, each
  // mapped to the field after which the "Save as template" controls render.
  const presetAnchorField = (
    {
      '01-declare-deps': 'extraPackages',
      '02-generate-dockerfile': 'dockerfile',
    } as Record<string, string>
  )[step.stepId];
  const supportsPresets = presetAnchorField !== undefined;
  const [presets, setPresets] = useState<EnvDepPreset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [appliedValues, setAppliedValues] = useState<FormValues | undefined>(undefined);
  const [formKey, setFormKey] = useState(0);
  const [saveAsTemplate, setSaveAsTemplate] = useState(false);
  const [makeGlobal, setMakeGlobal] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [presetError, setPresetError] = useState<string | null>(null);
  const [deletingTemplate, setDeletingTemplate] = useState(false);

  const refreshPresets = useCallback(async () => {
    if (!supportsPresets || !taskRepositoryId) return;
    try {
      const data = await api.get<{ presets: EnvDepPreset[] }>(
        `/env-dep-presets?repositoryId=${taskRepositoryId}&stepId=${step.stepId}`,
      );
      setPresets(data.presets);
    } catch {
      setPresets([]);
    }
  }, [supportsPresets, taskRepositoryId, step.stepId]);

  useEffect(() => {
    if (supportsPresets && showForm && taskRepositoryId) void refreshPresets();
  }, [supportsPresets, showForm, taskRepositoryId, refreshPresets]);

  // Picking a template remounts FormRenderer (via formKey) so its initial
  // values re-seed from the template; "— none —" reverts to the step's own
  // detected/saved values.
  function applyPreset(id: string) {
    setSelectedPresetId(id);
    const preset = id ? presets.find((p) => p.id === id) : null;
    setAppliedValues(preset ? (preset.values as FormValues) : undefined);
    setFormKey((k) => k + 1);
  }

  async function deleteSelectedPreset() {
    if (!selectedPresetId) return;
    const preset = presets.find((p) => p.id === selectedPresetId);
    if (!confirm(`Delete template "${preset?.name ?? ''}"?`)) return;
    setDeletingTemplate(true);
    try {
      await api.delete(`/env-dep-presets/${selectedPresetId}`);
      setSelectedPresetId('');
      await refreshPresets();
    } finally {
      setDeletingTemplate(false);
    }
  }

  // Wraps the normal step submit: when "Save as template" is ticked, persist
  // the template first (aborting on a blank name), then submit the step.
  async function handlePresetSubmit(values: FormValues) {
    if (saveAsTemplate) {
      const name = templateName.trim();
      if (!name) {
        setPresetError('Template name is required');
        return;
      }
      if (!taskRepositoryId) {
        setPresetError('No repository associated with this task');
        return;
      }
      try {
        await api.post('/env-dep-presets', {
          repositoryId: taskRepositoryId,
          stepId: step.stepId,
          name,
          values,
          global: makeGlobal,
        });
        await refreshPresets();
      } catch (err) {
        setPresetError((err as Error).message ?? 'Failed to save template');
        return;
      }
    }
    setPresetError(null);
    await onSubmit(values);
  }

  const renderAfterFieldFn = (fieldId: string, values: FormValues): React.ReactNode => {
    if (hasConnectionFields) {
      if (fieldId === 'ragConnectionString') return <PostgresTestButton formValues={values} />;
      if (fieldId === 'embeddingModel') return <OllamaTestButton formValues={values} />;
    }
    if (supportsPresets && fieldId === presetAnchorField) {
      return (
        <SaveAsTemplateControls
          checked={saveAsTemplate}
          onToggle={(v) => {
            setSaveAsTemplate(v);
            if (!v) setMakeGlobal(false);
            setPresetError(null);
          }}
          name={templateName}
          onNameChange={(v) => {
            setTemplateName(v);
            setPresetError(null);
          }}
          global={makeGlobal}
          onGlobalToggle={(v) => {
            setMakeGlobal(v);
            setPresetError(null);
          }}
          error={presetError}
        />
      );
    }
    return null;
  };

  return (
    <Card className="flex flex-col gap-3">
      {(showCliPicker || showAutoContinue || showDeterministicNote) && (
        <div className="flex flex-col gap-2 border-b border-neutral-800 pb-3">
          {/* One grid cell per picker, each cell laid out label | CLI | effort at fixed
              widths, so the three columns line up across every row instead of each
              picker starting wherever the previous label happened to end. auto-fill
              drops cells per row as the window narrows; the cell width never changes,
              so nothing re-flows on a CLI switch. */}
          {showCliPicker && (
            <CliPickerGrid
              providers={providers}
              providerRestrictions={providerRestrictions}
              idPrefix={cliPickerId}
              roles={step.cliRoles}
              seats={step.miningSeats}
              defaultProviderId={effectiveCliProviderId}
              roundCliUnavailable={step.roundCliUnavailable}
              defaultEffortLevel={step.preferredEffortLevel}
              roleProviders={step.cliRoleProviders}
              roleEfforts={step.cliRoleEfforts}
              seatProviders={step.miningSeatProviders}
              seatEfforts={step.miningSeatEfforts}
              taskCliProviderId={taskCliProviderId}
              fallbackProviderId={fallbackProviderId}
              locked={cliLocked}
              busy={cliBusy}
              onChange={onChangeCli}
            />
          )}
          {/* Status line and auto-continue on their own row, below the grid. Both used to
              sit inside the picker row, where the three status messages inserted and
              removed an element on every CLI switch and re-flowed the pickers twice. The
              slot is always rendered so the text appears in place rather than pushing. */}
          <div className="flex items-center gap-x-4">
            {showCliPicker && (
              <span
                className={`min-w-[8rem] text-[11px] ${cliError ? 'text-red-400' : 'text-neutral-500'}`}
              >
                {cliError ?? (cliLocked ? 'locked while step running' : cliBusy ? 'saving...' : '')}
              </span>
            )}
            {showDeterministicNote && (
              <span className="text-[11px] text-neutral-500">
                Deterministic step — runs without an AI CLI
              </span>
            )}
            {showAutoContinue && (
              <label
                className="ml-auto flex cursor-pointer items-center gap-1.5 text-xs text-neutral-300"
                title="Auto-submit info-only and pre-configured steps so the workflow runs hands-free between the decision gates. Untick to confirm every step with a Continue button. Task-wide; applies from the next step decision."
              >
                <input
                  type="checkbox"
                  checked={autoContinue}
                  disabled={autoContinueBusy}
                  data-action="auto-continue"
                  onChange={onToggleAutoContinue}
                  className="h-3.5 w-3.5 rounded border-neutral-700 bg-neutral-950"
                />
                Auto-continue
              </label>
            )}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-neutral-500">#{step.stepIndex}</span>
          <h3 className="text-base font-semibold text-neutral-100">{step.title}</h3>
          <Badge variant={stepStatusVariant(step.status)}>{step.status}</Badge>
          <StepDuration
            startedAt={step.startedAt}
            endedAt={step.endedAt}
            idleMs={step.idleMs}
            waitingStartedAt={step.waitingStartedAt}
            status={step.status}
            taskCompletedAt={taskCompletedAt}
            carriedWorkMs={step.carriedWorkMs}
          />
          <StepTokens tokenUsage={step.tokenUsage} throughput={step.throughput} />
          <UserActiveDuration ms={userActiveDisplayMs} />
          {step.iterationCount > 0 && (
            <span
              className="rounded border border-indigo-700 bg-indigo-950/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-indigo-300"
              title={
                loopPassesPerRound > 1
                  ? 'Review/correct rounds completed for this step'
                  : 'Loop passes completed for this step'
              }
            >
              {iterBadgeLabel}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Surface B stamp pinned to the right, just left of the action buttons
              (centering read as random since each step's left content differs). */}
          <StepUsageStamp step={step} />
          {canActOnStep && (
            <>
              {step.stepId === BIZ_REQ_REVIEW_STEP_ID && step.status === 'failed' && (
                <Button
                  size="sm"
                  disabled={actionBusy}
                  onClick={() => void onRetryStep(BIZ_REQ_DRAFT_STEP_ID)}
                  title={BIZ_REQ_RERUN_TITLE}
                >
                  Re-run business requirements
                </Button>
              )}
              {canStop && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    if (
                      confirm('Stop this step? It stops without re-running; the task stays open.')
                    )
                      onStop();
                  }}
                  title="Stop this step. Keeps the environment; the task stays open and restartable."
                >
                  Stop
                </Button>
              )}
              {canRetry &&
                (() => {
                  const isActive = step.status === 'running' || step.status === 'waiting_cli';
                  const label = isActive ? 'Stop & retry' : 'Retry';
                  const title = isActive
                    ? 'Stop the running CLI for this step (and any downstream activity), then re-run from this step'
                    : RETRY_TITLE;
                  return (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={actionBusy}
                      data-action="retry"
                      onClick={() => onAction('retry')}
                      title={title}
                    >
                      {actionBusy ? (isActive ? 'Stopping…' : 'Retrying…') : label}
                    </Button>
                  );
                })()}
              {step.status === 'failed' && step.supportsAiFix && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={actionBusy}
                  onClick={() => onAction('retry_ai')}
                  title="Spawn an AI agent to diagnose and fix the failure, then re-run this step automatically. Uses the step's CLI provider."
                >
                  Retry with AI
                </Button>
              )}
              {step.errorHint?.type === 'local_model_destructive' && step.status === 'failed' && (
                <Button
                  size="sm"
                  disabled={actionBusy}
                  onClick={() => onAction('retry', { overrideLocalModel: true })}
                  title="Run this step on the current local model despite the reliability warning. Bypasses the block for this step only — other steps keep the guard."
                >
                  {actionBusy ? 'Overriding…' : 'Override and run'}
                </Button>
              )}
              {/* Not gated on status === 'failed': a fan-out step whose agents were killed
                  at their budget DEGRADES to done (the agent failed, not the code), and
                  that is precisely the step that needs a longer budget. errorHint is the
                  structural proof either way, and canRetry already covers done. */}
              {step.errorHint?.type === 'cli_timeout' && canRetry && (
                <Button
                  size="sm"
                  disabled={actionBusy}
                  onClick={() => {
                    // errorHint is the structural proof the CLI hit its budget on every
                    // rung — never the step's message copy, which outlives the state it
                    // describes. Narrowed inside the handler so the union stays exhaustive.
                    const hint = step.errorHint;
                    if (hint?.type !== 'cli_timeout') return;
                    const minutes = parseRetryTimeoutMinutes(
                      prompt(
                        `The CLI was stopped at its ${hint.lastBudgetMinutes}-minute budget on ${hint.attempts} attempt(s).\n\nMinutes to give it this time (${RETRY_TIMEOUT_MIN_MINUTES}–${RETRY_TIMEOUT_MAX_MINUTES}):`,
                        String(defaultRetryTimeoutMinutes(hint.lastBudgetMinutes)),
                      ),
                    );
                    if (minutes === null) return;
                    void onAction('retry', { timeoutMinutes: minutes });
                  }}
                  title="Re-run this step with a CLI timeout you choose, instead of the automatic budget ladder. Use when the pass is genuinely long rather than stuck."
                >
                  {actionBusy ? 'Retrying…' : 'Retry with longer timeout'}
                </Button>
              )}
              {/* Never on a step the run has moved past: there, Retry is the only coherent
                  recovery (it resets this step and everything after it), while a resume would
                  leave this row and the frontier row both live. */}
              {isResumableStep(step) && !isPastStep && (
                <Button
                  size="sm"
                  disabled={actionBusy}
                  onClick={() => onAction('resume')}
                  title={RESUME_TITLE}
                >
                  {actionBusy ? 'Resuming…' : resumeButtonLabel(step)}
                </Button>
              )}
              {onResolveRestore && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={onResolveRestore}
                  disabled={actionBusy}
                >
                  Resolve database restore
                </Button>
              )}
              {(step.status === 'failed' || step.status === 'waiting_form') && step.canSkip && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={actionBusy}
                  onClick={() => onAction('skip')}
                  title={
                    step.stepId === '01-worktree-setup'
                      ? 'Run from the project root (the repo’s current branch) instead of creating an isolated branch/worktree.'
                      : 'Skip this optional step and continue to the next one.'
                  }
                >
                  {step.stepId === '01-worktree-setup' ? 'Skip — work from project root' : 'Skip'}
                </Button>
              )}
              {step.status === 'failed' && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={actionBusy}
                  onClick={() => onAction('abort')}
                  title="Give up on this step and cancel the task (tears down the environment)."
                >
                  Abort
                </Button>
              )}
            </>
          )}
          <span className="font-mono text-xs text-neutral-500">{step.stepId}</span>
        </div>
      </div>

      {step.statusMessage && (step.status === 'running' || step.status === 'waiting_cli') && (
        <div className="flex items-center gap-2 rounded-md border border-indigo-900/50 bg-indigo-950/30 px-3 py-2 text-xs text-indigo-300">
          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-indigo-400" />
          {step.statusMessage}
        </div>
      )}

      {step.warningMessage && (
        <InlineMarkdown
          body={stepDisplayText(step.warningMessage)}
          className="rounded-md border border-amber-900/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-300 [overflow-wrap:anywhere]"
        />
      )}

      {failure && (
        // Only while the row has NOT ended successfully — see failureBanner (lib/step-banners) for
        // why a `done` row's error_message is either stale or a deliberate fix-loop diagnosis.
        // Steps that ended well but with caveats use degradedNote / warningMessage instead.
        <div className="whitespace-pre-wrap rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-300 [overflow-wrap:anywhere]">
          {failure.text}
        </div>
      )}

      {rejectedReply && (
        <div className="rounded-md border border-amber-900/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
          {rejectedReply.text}
        </div>
      )}

      {step.degradedNote && (
        <InlineMarkdown
          body={stepDisplayText(step.degradedNote)}
          className="rounded-md border border-amber-900/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-300 [overflow-wrap:anywhere]"
        />
      )}

      {step.errorHint?.type === 'cli_login_required' && step.status === 'failed' && !taskDead && (
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={actionBusy} onClick={onCliLogin}>
            Log in to {step.errorHint.providerName}
          </Button>
          <span className="text-xs text-neutral-400">
            We&apos;ll prompt you to retry the step right after you log in.
          </span>
        </div>
      )}

      {step.errorHint?.type === 'provider_unavailable' && step.status === 'failed' && (
        <div className="rounded-md border border-amber-700/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
          <span className="font-medium">
            {step.errorHint.providerName
              ? `Provider ${step.errorHint.providerName} `
              : 'The CLI provider '}
            {PROVIDER_UNAVAILABLE_COPY[step.errorHint.reason].headline}.
          </span>{' '}
          {PROVIDER_UNAVAILABLE_COPY[step.errorHint.reason].remedy}
        </div>
      )}

      {actionError && (
        <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-300">
          {actionError}
        </div>
      )}

      {showForm && schema?.submitAction === 'retry' ? (
        <div className="flex flex-col gap-3 border-t border-neutral-800 pt-4">
          <div>
            <h3 className="text-lg font-semibold text-neutral-50">{schema.title}</h3>
            {schema.description && (
              <InlineMarkdown body={schema.description} className="mt-1 text-sm text-neutral-400" />
            )}
          </div>
          {actionError && (
            <div className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-xs text-red-300">
              {actionError}
            </div>
          )}
          <div>
            <Button disabled={actionBusy || taskDead} onClick={() => onAction('retry')}>
              {actionBusy ? 'Retrying…' : (schema.submitLabel ?? 'Retry')}
            </Button>
          </div>
        </div>
      ) : (
        showForm && (
          <div className="flex flex-col gap-4 border-t border-neutral-800 pt-4">
            {supportsPresets && taskRepositoryId && (
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={`tpl-${step.stepId}`}
                  className="text-sm font-medium text-neutral-200"
                >
                  Apply saved template
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id={`tpl-${step.stepId}`}
                    value={selectedPresetId}
                    onChange={(e) => applyPreset(e.target.value)}
                    className="h-10 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-3 text-sm text-neutral-100 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500"
                  >
                    <option value="">— none —</option>
                    {presets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.repositoryId === null ? `[global] ${p.name}` : p.name}
                      </option>
                    ))}
                  </select>
                  {selectedPresetId && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={deletingTemplate}
                      onClick={() => void deleteSelectedPreset()}
                    >
                      {deletingTemplate ? 'Deleting…' : 'Delete'}
                    </Button>
                  )}
                </div>
                {presets.length === 0 && (
                  <p className="text-xs text-neutral-500">
                    No saved templates for this repository yet.
                  </p>
                )}
              </div>
            )}
            <FormRenderer
              key={`${step.id}-${formPark ?? ''}${supportsPresets ? `-${formKey}` : ''}`}
              schema={schema}
              initialValues={supportsPresets ? (appliedValues ?? initialValues) : initialValues}
              disabled={taskDead}
              submitting={submitting}
              errorMessage={submitError}
              onSubmit={supportsPresets ? handlePresetSubmit : onSubmit}
              repositoryId={taskRepositoryId}
              persistPrefix={uiPrefix}
              renderAfterField={
                hasConnectionFields || supportsPresets ? renderAfterFieldFn : undefined
              }
              headerSlot={
                formHeaderPanels.length > 0
                  ? renderStepPanels(formHeaderPanels, step, taskId, taskEnded)
                  : undefined
              }
              beforeFieldsSlot={
                formBeforeFieldsPanels.length > 0 ? (
                  // Gate-2: the live browser (or, in direct mode, the URL info box) sits
                  // BELOW the verification status table but ABOVE the approve/reject
                  // decision — review the results, test, then decide.
                  renderStepPanels(formBeforeFieldsPanels, step, taskId, taskEnded)
                ) : step.status === 'waiting_form' &&
                  (step.detectOutput as { knowledgeDiffArtifactPath?: string | null } | null)
                    ?.knowledgeDiffArtifactPath ? (
                  // Any knowledge gate that published a diff artifact — the learning capture
                  // (11) and the KB commit (11b). Keyed on the artifact, not on a step id, so
                  // a third gate needs no change here. It sits BELOW the drafted-artifact
                  // disclosures but ABOVE the checkboxes / instruction / submit — review (and,
                  // where the artifact allows it, correct) what will be written, then decide.
                  <CommitDiffViewer
                    taskId={taskId}
                    artifactPath={
                      (step.detectOutput as { knowledgeDiffArtifactPath: string })
                        .knowledgeDiffArtifactPath
                    }
                  />
                ) : undefined
              }
              onSkip={step.canSkip && !taskDead ? () => onAction('skip') : undefined}
              skipLabel={
                step.stepId === '01-worktree-setup' ? 'Skip — work from project root' : undefined
              }
              skipDisabled={actionBusy}
            />
          </div>
        )
      )}

      {/* Done/skipped steps: re-show the spec/summary disclosures (business
          requirements, technical spec, gate reviews, …) read-only so they stay
          reviewable after the interactive form is gone. */}
      {step.status !== 'waiting_form' && (
        <>
          <StatusSummary items={schema?.statusSummary} persistPrefix={uiPrefix} />
          <InfoSections sections={schema?.infoSections} persistPrefix={uiPrefix} />
        </>
      )}
      {(step.summary ?? '').trim().length > 0 ? (
        <PersistedDetails
          persistKey={`${uiPrefix}:summary`}
          className="rounded-md border border-neutral-800 bg-neutral-950/60"
          summaryClassName="cursor-pointer select-none px-3 py-2 text-sm text-neutral-200 marker:text-neutral-500 hover:bg-neutral-900"
          summary={<span className="font-medium">What the agent did</span>}
        >
          <div className="border-t border-neutral-800">
            <MarkdownView body={step.summary ?? ''} enhanced />
          </div>
        </PersistedDetails>
      ) : (
        /* The recap pass failed. Open by default and on its own persist key: a stored
           collapse from the success panel must not hide the one state the user has to
           act on, and the step itself looks fine, so nothing else on the card says so. */
        step.summaryError && (
          <PersistedDetails
            persistKey={`${uiPrefix}:summary-error`}
            defaultOpen
            className="rounded-md border border-red-900/60 bg-red-950/30"
            summaryClassName="cursor-pointer select-none px-3 py-2 text-sm text-red-300 marker:text-red-500 hover:bg-red-950/50"
            summary={<span className="font-medium">What the agent did — recap failed</span>}
          >
            <div className="flex flex-col gap-2 border-t border-red-900/60 px-3 py-2">
              <p className="text-xs text-red-200">
                The step itself is unaffected — only the short recap
                {step.summaryError.providerLabel ? (
                  <>
                    {' '}
                    failed, on{' '}
                    <span className="font-medium">{step.summaryError.providerLabel}</span>
                  </>
                ) : (
                  ' failed'
                )}
                . Pick a different CLI under &ldquo;Summary CLI&rdquo; on the task, or turn the
                recap off there.
              </p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-red-950/50 p-2 font-mono text-[11px] text-red-200">
                {step.summaryError.message}
              </pre>
            </div>
          </PersistedDetails>
        )
      )}

      {step.status !== 'waiting_form' && (step.detectOutput !== null || step.output !== null) && (
        <button
          type="button"
          onClick={() => setShowOutput((v) => !v)}
          className="self-start text-xs text-indigo-400 underline"
        >
          {showOutput ? 'Hide' : 'Show'} output
        </button>
      )}

      {showOutput && (
        <div className="flex flex-col gap-2">
          {promptReply !== null && (
            <div>
              <div className="text-xs font-medium text-neutral-400">Reply</div>
              <MarkdownView body={promptReply} />
            </div>
          )}
          {step.detectOutput !== null && (
            <div>
              <div className="text-xs font-medium text-neutral-400">Detect</div>
              <pre className="overflow-auto rounded bg-neutral-950 p-2 text-[11px] text-neutral-400">
                {JSON.stringify(step.detectOutput, null, 2)}
              </pre>
            </div>
          )}
          {step.output !== null && (
            <div>
              <div className="text-xs font-medium text-neutral-400">Apply</div>
              <pre className="overflow-auto rounded bg-neutral-950 p-2 text-[11px] text-neutral-400">
                {stepOutputText(step.output)}
              </pre>
            </div>
          )}
        </div>
      )}

      <StepRagStatsToggle
        state={ragStats}
        expanded={showRagStats}
        onToggle={() => setShowRagStats((v) => !v)}
      />
      {ragStats === 'queries' && showRagStats && (
        <RagStatsPanel
          taskId={taskId}
          stepId={step.stepId}
          stepRowId={step.id}
          live={!taskEnded && !taskDead}
        />
      )}

      {step.cliInvocationCount > 0 && (
        <StepTerminal
          taskId={taskId}
          stepRowId={step.id}
          autoExpand={step.status === 'running' || step.status === 'waiting_cli'}
          statusMessage={step.statusMessage}
        />
      )}
      {park && (
        // Runtime-parked: the step is queued for a runtime slot. It may have prior invocations
        // from an interrupted run — their terminals render collapsed above (a pending step does
        // not auto-expand), so this prominent amber "queued" panel is the current signal and the
        // task reads as waiting-in-line, not a stuck blank you have to scroll up to explain.
        // Visibility comes from parkBanner (lib/step-banners) — gated on the wait marker, never on
        // the presence of the copy.
        <div className="flex items-center gap-2 rounded-md border border-amber-900/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-amber-400" />
          <InlineMarkdown body={park.text} className="min-w-0 [overflow-wrap:anywhere]" />
        </div>
      )}

      {/* The live browser belongs to the RUN, not to the record of it. Once 08a is done the
          agent's session is over and the next interactive surface is Gate 2's own panel, so the
          card keeps only its evidence gallery — same as Gate 2, whose panel disappears with the
          form when the user submits. Left mounted it read as a browser you could still open,
          and expanding it re-bridged (or cold-booted) a desktop nothing was driving. */}

      {renderStepPanels(cardFooterPanels, step, taskId, taskEnded)}
    </Card>
  );
}

// StepCard's handler props are inline arrows, new on every TaskDetailPage render, so the
// comparator skips them. A card whose data does not change keeps the handlers of its last
// render for as long as that lasts. So a handler may capture only the card's own `step`
// (a compared prop) and must reach everything else through cardActionsRef: a page function
// or a list such as `steps` named in the arrow itself would be read as it was back then.
const STEP_CARD_FN_PROPS = new Set<keyof StepCardProps>([
  'onSubmit',
  'onAction',
  'onRetryStep',
  'onStop',
  'onCliLogin',
  'onChangeCli',
  'onToggleAutoContinue',
]);

function stepCardPropsEqual(prev: Readonly<StepCardProps>, next: Readonly<StepCardProps>): boolean {
  for (const key of Object.keys(next) as (keyof StepCardProps)[]) {
    if (STEP_CARD_FN_PROPS.has(key)) continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

const StepCard = memo(StepCardImpl, stepCardPropsEqual);

// Lazy-loaded RAG retrieval stats for the discovery step: the rag_search calls
// made during the step, with the KB-vs-code hit split + top scores. `code`
// being non-zero is the signal that code (not just KB) is actually retrieved.
const RAG_STATS_POLL_MS = 10_000;

function RagStatsPanel({
  taskId,
  stepId,
  stepRowId,
  live,
}: {
  taskId: string;
  stepId: string;
  stepRowId: string;
  live: boolean;
}) {
  const [queries, setQueries] = useState<RagQueryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      api
        .get<{ queries: RagQueryEntry[] }>(
          `/tasks/${taskId}/steps/${stepId}/rag-queries?stepRowId=${encodeURIComponent(stepRowId)}`,
        )
        .then((d) => {
          if (cancelled) return;
          setQueries(d.queries);
          setError(null);
        })
        .catch((e) => {
          if (!cancelled) setError((e as Error).message ?? 'Failed to load RAG stats');
        });
    void load();
    // Query counts freeze when the step ends, but usage assessments arrive at
    // finalization. Poll while the task is live; its completion triggers one
    // final fetch through this effect's dependency on `live`.
    if (!live) {
      return () => {
        cancelled = true;
      };
    }
    const t = setInterval(() => void load(), RAG_STATS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [taskId, stepId, stepRowId, live]);

  // A failed POLL must not blank a panel that is already showing data — the error
  // only replaces the panel when there is nothing to fall back to.
  if (error && !queries) return <p className="text-xs text-red-400">{error}</p>;
  if (!queries) return <p className="text-xs text-neutral-500">Loading RAG stats…</p>;
  if (queries.length === 0)
    return <p className="text-xs text-neutral-500">No RAG queries recorded for this step.</p>;

  const totalHits = queries.reduce((s, q) => s + q.hitCount, 0);
  const totalKb = queries.reduce((s, q) => s + q.kbHits, 0);
  const totalCode = queries.reduce((s, q) => s + q.codeHits, 0);
  const totalRunbook = queries.reduce((s, q) => s + q.runbookHits, 0);
  const totalLearning = queries.reduce((s, q) => s + q.learningHits, 0);
  const withHits = queries.filter((q) => q.hitCount > 0).length;
  // Effectiveness: how often RAG returned anything, and the source-type split of
  // the chunks it returned. learningPct is the remainder so the four always sum
  // to 100%.
  const ragUsedPct = queries.length ? Math.round((withHits / queries.length) * 100) : 0;
  const totalChunks = totalKb + totalCode + totalRunbook + totalLearning;
  const kbPct = totalChunks ? Math.round((totalKb / totalChunks) * 100) : 0;
  const codePct = totalChunks ? Math.round((totalCode / totalChunks) * 100) : 0;
  const runbookPct = totalChunks ? Math.round((totalRunbook / totalChunks) * 100) : 0;
  const learningPct = totalChunks ? Math.max(0, 100 - kbPct - codePct - runbookPct) : 0;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-neutral-300">
        <span>{queries.length} queries</span>
        <span>{withHits} returned hits</span>
        <span>{totalHits} hits total</span>
        <span className="text-indigo-300">KB: {totalKb}</span>
        <span className="text-emerald-300">code: {totalCode}</span>
        <span className="text-amber-300">runbook: {totalRunbook}</span>
        <span className="text-sky-300">learning: {totalLearning}</span>
      </div>
      <div className="max-h-80 overflow-auto rounded border border-neutral-800">
        <table className="w-full text-left text-[11px]">
          <thead className="sticky top-0 bg-neutral-900 text-neutral-400">
            <tr>
              <th className="px-2 py-1 font-medium">Query</th>
              <th className="px-2 py-1 font-medium">Usage</th>
              <th className="px-2 py-1 text-right font-medium">hits</th>
              <th className="px-2 py-1 text-right font-medium">kb</th>
              <th className="px-2 py-1 text-right font-medium">code</th>
              <th className="px-2 py-1 text-right font-medium">runbook</th>
              <th className="px-2 py-1 text-right font-medium">learning</th>
              <th className="px-2 py-1 text-right font-medium">top rrf</th>
              <th className="px-2 py-1 text-right font-medium">top dense</th>
            </tr>
          </thead>
          <tbody className="text-neutral-300">
            {queries.map((q) => (
              <tr
                key={q.id}
                className={`border-t border-neutral-800 align-top ${ragUsageStyle(q.usageAssessment).className}`}
              >
                <td className="px-2 py-1 font-mono">
                  <Link
                    href={`/settings/rag-playground?queryId=${q.id}`}
                    className="text-indigo-300 hover:underline"
                    title="Inspect results and rerun in RAG Playground"
                  >
                    {q.query}
                  </Link>
                </td>
                <td className="px-2 py-1" title={ragUsageStyle(q.usageAssessment).title}>
                  {ragUsageStyle(q.usageAssessment).label}
                </td>
                <td className="px-2 py-1 text-right">{q.hitCount}</td>
                <td className="px-2 py-1 text-right text-indigo-300">{q.kbHits}</td>
                <td className="px-2 py-1 text-right text-emerald-300">{q.codeHits}</td>
                <td className="px-2 py-1 text-right text-amber-300">{q.runbookHits}</td>
                <td className="px-2 py-1 text-right text-sky-300">{q.learningHits}</td>
                <td className="px-2 py-1 text-right font-mono">{q.maxRrf.toFixed(4)}</td>
                <td className="px-2 py-1 text-right font-mono">{q.maxDense.toFixed(3)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-neutral-400">
        Discovery hit-rate <span className="text-neutral-200">{ragUsedPct}%</span> — share of
        queries that returned at least one pointer · of retrieved chunks{' '}
        <span className="text-indigo-300">{kbPct}% KB</span> /{' '}
        <span className="text-emerald-300">{codePct}% code</span> /{' '}
        <span className="text-amber-300">{runbookPct}% runbook</span> /{' '}
        <span className="text-sky-300">{learningPct}% learning</span>
      </p>
      <p className="text-[11px] leading-relaxed text-neutral-500">
        Finalization reviews usage: green means evidence of use, amber means no results or an
        explicit rejection, and neutral means unclear or not assessed. Open a query to inspect its
        results and review evidence.
      </p>
      <p className="text-[11px] leading-relaxed text-neutral-500">
        RAG is a discovery tool: these counts measure pointers surfaced, not work done. The agent
        grounds every lead with the code-navigation tools available to its CLI plus exact file
        searches and direct reads — that step is intentionally not measured here, so a low hit-rate
        is not a low-quality signal.
      </p>
    </div>
  );
}

// "Save as template" controls injected after a preset-enabled env-replicate
// step's anchor field (step 1 deps, step 2 Dockerfile). Ticking the checkbox
// reveals a required name input; the existing submit then also saves the
// template. State lives in the parent StepCard so it never becomes part of the
// submitted FormValues.
function SaveAsTemplateControls({
  checked,
  onToggle,
  name,
  onNameChange,
  global,
  onGlobalToggle,
  error,
}: {
  checked: boolean;
  onToggle: (value: boolean) => void;
  name: string;
  onNameChange: (value: string) => void;
  global: boolean;
  onGlobalToggle: (value: boolean) => void;
  error: string | null;
}) {
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-neutral-800 pt-3">
      <label className="flex items-center gap-2 text-sm text-neutral-200">
        <input type="checkbox" checked={checked} onChange={(e) => onToggle(e.target.checked)} />
        <span>Save as template</span>
      </label>
      {checked && (
        <div className="flex flex-col gap-1 pl-6">
          <div className="flex items-center gap-3">
            <div className="flex-1">
              <Input
                value={name}
                placeholder="Template name"
                maxLength={255}
                onChange={(e) => onNameChange(e.target.value)}
              />
            </div>
            <label className="flex shrink-0 items-center gap-2 text-sm text-neutral-200">
              <input
                type="checkbox"
                checked={global}
                onChange={(e) => onGlobalToggle(e.target.checked)}
              />
              <span>Make global</span>
            </label>
          </div>
          <p className="text-xs text-neutral-500">
            Global templates are reusable across all your repositories.
          </p>
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>
      )}
    </div>
  );
}
