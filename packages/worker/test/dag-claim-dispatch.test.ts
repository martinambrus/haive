import { schema } from '@haive/database';
import { expect, it, vi } from 'vitest';
import { ingestReviewRun, resolveDagPhase } from '../src/step-engine/dag-executor.js';
import { grantFor } from './support/claim-dispatch.js';
import type { ClaimDispatch } from '@haive/shared/task-claims';

vi.mock('../src/orchestrator/dispatcher.js', () => ({
  resolveTaskDispatch: async (
    _db: unknown,
    _task: string,
    req: { claimDispatch?: ClaimDispatch },
  ) => ({
    mode: 'cli',
    invocation: { kind: 'cli', spec: {} },
    claimContext: grantFor(req.claimDispatch),
  }),
}));
vi.mock('../src/step-engine/step-runner.js', () => ({ resolvePreferredCli: async () => ({}) }));
vi.mock('../src/secrets/user-git-identity.js', () => ({ resolveGitEnv: async () => ({}) }));
vi.mock('../src/step-engine/steps/onboarding/_helpers.js', () => ({
  loadPreviousStepOutput: async () => ({
    output: { worktreePath: '/repo/task', branchName: 'task' },
  }),
}));
vi.mock('../src/step-engine/steps/workflow/_spec-artifact.js', () => ({
  resolveSpecView: async () => ({ text: '' }),
  briefFromTaskMeta: () => '',
}));
vi.mock('../src/step-engine/steps/workflow/_plan-impact.js', () => ({
  loadPlanImpactContext: async () => null,
  planImpactBlock: () => '',
}));
vi.mock('../src/step-engine/steps/workflow/_claim-changes.js', () => ({
  loadClaimChangesBlock: async () => '',
}));
vi.mock('../src/attachments/expand-archives.js', () => ({
  ensureArchivesExpanded: async () => {},
}));
vi.mock('../src/step-engine/attachments-context.js', () => ({
  augmentPromptWithAttachments: async () => '',
}));
vi.mock('../src/step-engine/task-ledger.js', () => ({
  augmentPromptWithLedger: async () => 'code',
}));
vi.mock('../src/step-engine/terseness-context.js', () => ({
  augmentPromptWithTerseness: async () => 'code',
}));
vi.mock('../src/step-engine/guidance-context.js', () => ({
  pendingGuidance: () => ({ [Symbol.asyncDispose]: async () => {} }),
  augmentDagCoderPromptWithLearnedGuidance: async () => 'code',
}));
vi.mock('../src/step-engine/steps/workflow/_fix-attempts.js', () => ({
  ATTEMPT_INSTRUCTION: '',
  observeAttempts: async () => [],
  attemptsPrompt: () => '',
}));
vi.mock('../src/step-engine/steps/workflow/_fix-test-store.js', () => ({
  finishFixTestCapture: async () => {},
}));

it.each(['issue', 'review-fix'] as const)(
  'inserts the %s claim grant on the reserved invocation',
  async (seat) => {
    const taskId = 'task',
      userId = 'user',
      stepId = '06c-dag-execute';
    const current = { id: 'step', taskId, stepId, rerunGeneration: 3, round: 0 };
    const ctx = { taskId, userId, repoPath: '/repo', sandboxWorkdir: '/workspace' };
    const params = { taskId, userId, epoch: 2, providers: [], deps: {} };
    const stepDef = {
      metadata: { id: stepId },
      dagExecute: { buildCoderPrompt: () => 'code', requiredCapabilities: ['tool_use'] },
    };
    const issue = {
      id: 'issue',
      issueKey: 'I1',
      title: 'Update',
      level: 0,
      worktreePath: '/repo/issue',
      outcome: 'pending',
      cliInvocationId: null,
      innerIteration: 1,
      filesModified: [],
    };
    // Stop at the actual invocation insert, before either path can enqueue work.
    const stop = new Error('insert reached');
    const values = vi.fn(() => {
      throw stop;
    });
    const db = {
      query: {
        taskDagPlans: { findFirst: async () => ({ id: 'plan', mode: 'dag' }) },
        tasks: { findFirst: async () => ({}) },
      },
      transaction: (work: (tx: unknown) => unknown) => work(db),
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === schema.taskDagIssues) return [issue];
            if (table === schema.taskSteps) return { for: async () => [current] };
            if (table === schema.taskDagLevels)
              return { orderBy: async () => [{ level: 0, checkpointedAt: null }] };
            return { orderBy: () => ({ limit: async () => [] }) };
          },
        }),
      }),
      insert: (table: unknown) => {
        expect(table).toBe(schema.cliInvocations);
        return { values };
      },
    };
    const run =
      seat === 'issue'
        ? resolveDagPhase(
            db as never,
            stepDef as never,
            current as never,
            ctx as never,
            params as never,
          )
        : ingestReviewRun(
            {
              db,
              current,
              params,
              stepDef,
              taskId,
              specView: { text: '' },
              attachmentsNotice: '',
              providers: [],
            } as never,
            issue as never,
            { role: 'coder' } as never,
            { supersededAt: new Date(), errorMessage: null, exitCode: null } as never,
          );
    await expect(run).rejects.toBe(stop);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'dag_parallel',
        taskStepId: current.id,
        claimContext: grantFor({ seat, userId, stepId, epoch: 2, stepGeneration: 3 }),
      }),
    );
  },
);
