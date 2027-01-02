import type { Database } from '@haive/database';
import { MODEL_HEALTH_STEP_IDS, type StepCapability } from '@haive/shared';
import { PromptBudgetExceededError } from '@haive/shared/step';
import { announcementGate, selectClaimNotices } from '@haive/shared/task-claims';
import { PromptTooLargeError } from '../cli-adapters/prompt-delivery.js';
import type { DispatchPlan } from '../orchestrator/dispatcher.js';
import {
  ClaimReservationMiss,
  peekClaimInbox,
  promptReceipt,
  reserveClaimNotices,
  type InboxNotice,
} from './claim-inbox.js';
import type { StepDefinition } from './step-definition.js';
import type { RunGuard } from './step-ownership.js';
import type { AdvanceStepParams, TaskStepRow } from './step-runner.js';

export function receivesWorkflowNotices(step: StepDefinition): boolean {
  const id = step.metadata.id;
  return (
    step.metadata.workflowType === 'workflow' &&
    !MODEL_HEALTH_STEP_IDS.includes(id) &&
    !step.mergeResolve &&
    // Classifiers, recaps and plan or learning writers must leave the notice for a working agent.
    ![
      '00-triage',
      '00b-estimate',
      '06-run-config',
      '10-gate-3-commit',
      '11-phase-8-learning',
      '11d-skill-sync',
      '13-pr-wait',
    ].includes(id) &&
    !id.startsWith('01f') &&
    !id.startsWith('11f')
  );
}

export function receivesDagNotices(
  step: StepDefinition,
  role: 'issue' | 'reviewer' | 'coder' | 'issue_advisor',
  capabilities: StepCapability[],
) {
  return (
    receivesWorkflowNotices(step) &&
    !!step.dagExecute &&
    role !== 'issue_advisor' &&
    capabilities.includes('tool_use')
  );
}

/** One bounded read supplies a serial dispatch loop. Only the conditional update in
 * the owned insert can win a notice. A miss rolls back even the partial winners. */
export class ClaimNoticePass {
  private pending?: InboxNotice[];
  constructor(
    private db: Database,
    private params: AdvanceStepParams,
    private current: TaskStepRow,
  ) {}

  private async select() {
    const { taskId } = this.params;
    if (!this.pending) this.pending = await peekClaimInbox(this.db, taskId, 'batch');
    else if (this.pending.length && !(await announcementGate({ taskId }))) return [];
    return selectClaimNotices(this.pending);
  }

  private discard(ids: string[]) {
    this.pending = this.pending?.filter((entry) => !ids.includes(entry.eventId));
  }

  retry(error: unknown) {
    if (!(error instanceof ClaimReservationMiss)) throw error;
    this.discard(error.lost);
  }

  async prepare(
    eligible: boolean,
    base: string,
    build: (
      text: string,
      flags: { hasClaimNotices?: true; claimDispatch?: undefined },
    ) => Promise<DispatchPlan>,
  ) {
    const { epoch, userId, capturePreparedDispatch, claimIntegrationSync } = this.params;
    if (eligible && epoch != null && !capturePreparedDispatch && !claimIntegrationSync) {
      const entries = await this.select();
      if (entries.length) {
        const addition = entries.map((n) => '\n\n' + n.text).join('');
        // A receiving command must never acquire the publisher's MCP surface.
        const plan = await build(base + addition, {
          hasClaimNotices: true,
          claimDispatch: undefined,
        }).catch((error: unknown) => {
          if (error instanceof PromptTooLargeError || error instanceof PromptBudgetExceededError)
            return null;
          throw error;
        });
        if (
          plan?.mode !== 'skip' &&
          plan?.invocation?.kind === 'cli' &&
          plan.effectivePrompt?.includes(addition)
        ) {
          const receipt = promptReceipt(entries, userId, epoch, this.current.rerunGeneration);
          const reserve: RunGuard = async (tx, run) => {
            await reserveClaimNotices(tx, run, entries);
            this.discard(receipt.eventIds);
          };
          return { plan, receipt, reserve };
        }
      }
    }
    return { plan: await build(base, {}), receipt: undefined, reserve: undefined };
  }
}
