import type { StopActivityResult } from './api-client';
import { isTaskDead, taskRepositoryDeleted } from './step-banners';
import type { TaskToneLike } from './task-tone';

export type TaskBadgeKind = 'finished' | 'dead' | 'paused' | 'slotWait' | 'status';

/** Durable budget park on a live task, independent of stored display copy. */
export function isBudgetHeld(task: TaskToneLike): boolean {
  if (['completed', 'cancelled', 'failed'].includes(task.status) || isTaskDead(task)) return false;
  return task.budgetParkedAt != null;
}

/** A spend figure cut to six decimals, never rounded up: near a limit that would read as reached. */
export function budgetUsdText(usd: string): string {
  return usd.replace(/(\.\d{6})\d+$/, '$1');
}

/** Resume carries fresh figures, which can differ from the last successful poll. */
export function budgetResumeNotice(error: {
  code?: string;
  status?: number;
  body?: unknown;
}): string | null {
  if (error.status !== 409 || error.code !== 'task_budget_exceeded') return null;
  const budget = (error.body as { budget?: Record<string, unknown> } | undefined)?.budget;
  const figures: string[] = [];
  if (budget?.tokenLimit != null)
    figures.push(`${budget.totalTokens ?? 'Unknown'} / ${budget.tokenLimit} tokens`);
  if (budget?.costLimitUsd != null)
    figures.push(
      `$${budgetUsdText(String(budget.costUsd ?? 'Unknown'))} / $${budget.costLimitUsd} USD`,
    );
  return `Resume refused: task budget reached${figures.length ? ` (${figures.join('; ')})` : ''}. Raise or clear a limit, then Resume.`;
}

/** Which badge the task page wears, most specific first: finished, dead, paused, slot wait, status. */
export function taskBadgeKind(task: TaskToneLike): TaskBadgeKind {
  if (task.status === 'completed' || task.status === 'cancelled') return 'finished';
  if (isTaskDead(task)) return 'dead';
  if (task.pausedAt || isBudgetHeld(task)) return 'paused';
  if (task.slotWait) return 'slotWait';
  return 'status';
}

export type TaskMenuKey = 'start' | 'retry' | 'resume' | 'pause' | 'stop' | 'cancel';

export interface TaskStopState {
  stepRunning: boolean;
  currentStepStatus?: string | null;
}

/** Stop covers live work and the current row waiting to be claimed after a hand-off or Retry. */
export function taskCanStop(task: TaskToneLike, opts: TaskStopState): boolean {
  if (isTaskDead(task) || task.status === 'completed' || task.status === 'cancelled') return false;
  return (
    opts.stepRunning ||
    opts.currentStepStatus === 'running' ||
    opts.currentStepStatus === 'waiting_cli' ||
    (task.status === 'running' && opts.currentStepStatus === 'pending')
  );
}

/** The entries of the task page's actions menu. A dead task keeps Cancel and nothing else. */
export function taskMenuKeys(
  task: TaskToneLike & {
    pauseLocked?: boolean;
    repositoryId?: string | null;
    type?: string;
    metadata?: unknown;
  },
  opts: TaskStopState,
): TaskMenuKey[] {
  if (isTaskDead(task)) return ['cancel'];
  const open = task.status !== 'completed' && task.status !== 'cancelled';
  const keys: TaskMenuKey[] = [];
  if (task.status === 'created') keys.push('start');
  if (task.status === 'failed' && !taskRepositoryDeleted(task)) keys.push('retry');
  if (open) {
    if (task.pausedAt != null) {
      if (!task.pauseLocked) keys.push('resume');
    } else if (isBudgetHeld(task)) keys.push('resume');
    else keys.push('pause');
  }
  if (taskCanStop(task, opts)) keys.push('stop');
  if (open) keys.push('cancel');
  return keys;
}

/** Created and never started: nothing queues it on its own, so its page offers Start. */
export function taskNotStarted(task: TaskToneLike): boolean {
  return task.status === 'created' && !isTaskDead(task);
}

/** The banner the task page shows while `taskNotStarted`: a bold lead, then the detail. */
export const notStartedBanner = {
  lead: 'This task has not started.',
  detail:
    'It was created without being started so its attachments could be uploaded first; nothing runs on it until you press Start.',
} as const;

/** What the task page's Steps tab says while the task has no step rows yet. */
export function noStepsMessage(task: TaskToneLike): string {
  return taskNotStarted(task)
    ? 'No steps recorded yet. This task has not started; press Start above and the task worker will populate them.'
    : 'No steps recorded yet. The task worker will populate them once it starts.';
}

/** Who the owner is told holds a paused task: an administrator's maintenance pause is not their own. */
export function pausedByLabel(task: { pausedByAdmin?: boolean }): string {
  return task.pausedByAdmin ? 'Paused by an administrator' : 'Paused by you';
}

/** The closing sentence of the paused banner: a locked pause has no Resume to press. */
export function pausedResumeHint(task: { pauseLocked?: boolean }): string {
  return task.pauseLocked
    ? 'Only an administrator can resume it.'
    : 'Press Resume to continue where it stopped.';
}

/** The state word a list shows for a task: `dead` ahead of the status it died in. */
export function taskStatusWord(task: TaskToneLike): string {
  return isTaskDead(task) ? 'dead' : task.status;
}

interface TaskClockRow {
  completedAt?: string | null;
  deadAt?: string | null;
}

/** When a task's clocks stopped: it finished, else it died. Null while they still run. */
export function taskStoppedAt(task: TaskClockRow): string | null {
  return task.completedAt ?? task.deadAt ?? null;
}

/** The instant a task's timers read up to: where they stopped, else `nowMs`. */
export function taskClockEndMs(task: TaskClockRow, nowMs: number): number {
  const stoppedAt = taskStoppedAt(task);
  return stoppedAt === null ? nowMs : new Date(stoppedAt).getTime();
}

export interface TaskActionNotice {
  message: string;
  warning: boolean;
}

export function sandboxKillNotice(
  result: Pick<StopActivityResult, 'killConfirmed'>,
): TaskActionNotice | null {
  return result.killConfirmed === false
    ? {
        message: 'Sandbox cleanup could not be confirmed. A CLI process may still be running.',
        warning: true,
      }
    : null;
}

/** An empty Stop can race a completion; only explicit zero counts prove nothing was stopped. */
export function stopResultNotice(result: Partial<StopActivityResult>): TaskActionNotice | null {
  return (
    sandboxKillNotice(result) ??
    (result.stopped === 0 && result.killed === 0 && result.cancelled === 0
      ? { message: 'Nothing was running to stop.', warning: false }
      : null)
  );
}
