import { DelayedError, type Job } from 'bullmq';
import type { Database } from '@haive/database';
import { reconcileTaskBudget, type BudgetTask } from '@haive/shared/stats-server';
import { safeErrorMessage } from '@haive/shared/logger';
import { deferJob } from './defer-job.js';
import { log } from './_shared.js';
import { PAUSE_POLL_MS } from '../../orchestrator/pause.js';

export interface BudgetJob {
  job: Pick<Job, 'id' | 'moveToDelayed'> & Partial<Pick<Job, 'updateData'>>;
  codexMaxWaitMs?: number;
  token?: string;
}

/** Retryable job refusal, never an invocation outcome. Direct callers have no
 * delay token; they receive the same refusal before any start/reservation write. */
export class TaskBudgetAdmissionError extends Error {
  constructor(options?: ErrorOptions) {
    super('Task budget holds this unstarted invocation', options);
    this.name = 'TaskBudgetAdmissionError';
  }
}

export async function deferBudgetInvocation(
  taskId: string,
  invocationId: string,
  queue?: BudgetJob,
): Promise<never> {
  if (!queue?.token) throw new TaskBudgetAdmissionError();
  try {
    await deferJob(queue.job, PAUSE_POLL_MS, queue.token);
  } catch (cause) {
    throw new TaskBudgetAdmissionError({ cause });
  }
  log.debug({ taskId, invocationId }, 'task budget: deferred invocation');
  throw new DelayedError();
}

export async function enforceTaskBudgetGate(
  db: Database,
  taskId: string,
  invocationId: string,
  task: BudgetTask,
  queue?: BudgetJob,
): Promise<void> {
  if (await reconcileTaskBudget(db, taskId, invocationId, task))
    await deferBudgetInvocation(taskId, invocationId, queue);
}

/** Usage is already committed. Neither failure branch nor a summary may lose its
 * outcome because this observation failed; the next admission recomputes it. */
export async function reconcileCompletedTaskBudget(
  db: Database,
  taskId: string,
  invocationId: string,
): Promise<void> {
  try {
    await reconcileTaskBudget(db, taskId, invocationId);
  } catch (err) {
    log.warn(
      { taskId, invocationId, error: safeErrorMessage(err) },
      'task budget reconciliation failed',
    );
  }
}
