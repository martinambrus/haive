import { DdevBootAbortedError } from '../../../sandbox/ddev-boot-cancellation.js';
import { TaskCancelledError } from '../../step-definition.js';

// The step runner recognises Stop only by the task cancellation error class.
export function rethrowDdevStepError(error: unknown): never {
  if (error instanceof DdevBootAbortedError) throw new TaskCancelledError();
  throw error;
}
