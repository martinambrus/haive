import { schema } from '@haive/database';
import { expect, it, vi } from 'vitest';
import { checkReceipt, notice, switches, watchInbox } from './support/claim-receipt.js';
import { ClaimReservationMiss } from '../src/step-engine/claim-inbox.js';
import { classifyDagIssueFailure } from '../src/step-engine/dag-failure-class.js';
import { STALE_CLAIM_PROMPT } from '../src/queues/cli-exec/failure-class.js';
import {
  ingestReviewRun,
  resolveReviewPhase,
  resolveDagPhase,
} from '../src/step-engine/dag-executor.js';
import { grantFor } from './support/claim-dispatch.js';
import type { ClaimDispatch } from '@haive/shared/task-claims';

vi.mock('../src/orchestrator/dispatcher.js', () => ({
  resolveTaskDispatch: async (
    _db: unknown,
    _task: string,
    req: { input: { prompt: string }; claimDispatch?: ClaimDispatch },
  ) => ({
    mode: 'cli',
    invocation: { kind: 'cli', spec: { stdin: req.input.prompt } },
    effectivePrompt: req.input.prompt,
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
  beginFixTestCapture: async () => {},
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

it('redrives a stale DAG prompt as a transient failure', () => {
  expect(classifyDagIssueFailure({ exitCode: -1, errorMessage: STALE_CLAIM_PROMPT })).toBe(
    'transient',
  );
});

async function dispatchDag(
  seat: 'issue' | 'reviewer' | 'review-fix',
  mode: (typeof switches)[number],
  miss = false,
) {
  const taskId = 'task',
    userId = 'user',
    stepId = '06c-dag-execute';
  const current = { id: 'step', taskId, stepId, rerunGeneration: 3, round: 0 };
  const ctx = {
    taskId,
    userId,
    repoPath: '/repo',
    sandboxWorkdir: '/workspace',
    logger: { info: vi.fn(), warn: vi.fn() },
  };
  const sent: { invocationId: string; spec: unknown }[] = [];
  const deps = {
    enqueueCliInvocation: async (job: (typeof sent)[number]) => {
      sent.push(job);
    },
  };
  const params = { taskId, userId, epoch: 2, providers: [], deps };
  const stepDef = {
    metadata: { id: stepId, workflowType: 'workflow' },
    dagExecute: { buildCoderPrompt: () => 'code', requiredCapabilities: ['tool_use'] },
  };
  const issues = ['I1', 'I2'].map((id) => ({
    id,
    issueKey: id,
    title: 'Update',
    level: 0,
    worktreePath: seat === 'reviewer' ? null : '/repo/issue',
    outcome: seat === 'issue' ? 'pending' : 'completed',
    resolution: null,
    cliInvocationId: null,
    innerIteration: 1,
    filesModified: [],
  }));
  const level = { id: 'level', level: 0, checkpointedAt: null };
  const rows: Record<string, unknown>[] = [];
  const db = {
    query: {
      taskDagPlans: { findFirst: async () => ({ id: 'plan', mode: 'dag' }) },
      tasks: { findFirst: async () => ({}) },
    },
    transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const start = rows.length;
      try {
        return await work(db);
      } catch (err) {
        rows.length = start;
        throw err;
      }
    },
    select: () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === schema.taskDagIssues) return issues;
          if (table === schema.taskSteps) return { for: async () => [current] };
          if (table === schema.taskDagLevels)
            return Object.assign([level], { orderBy: async () => [level] });
          return { orderBy: () => ({ limit: async () => [] }) };
        },
      }),
    }),
    update: () => ({ set: () => ({ where: () => ({ returning: async () => [current] }) }) }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          expect(table).toBe(schema.cliInvocations);
          const row = { ...values, id: 'run-' + rows.length };
          rows.push(row);
          return [row];
        },
      }),
    }),
  };
  const inbox = watchInbox(db as never, mode);
  if (miss) inbox.reserve.mockRejectedValueOnce(new ClaimReservationMiss([notice.eventId]));
  const ra = {
    db,
    current,
    params,
    stepDef,
    taskId,
    issues,
    level,
    deps,
    specView: { text: '' },
    attachmentsNotice: '',
    providers: [],
  };
  if (seat === 'issue')
    await resolveDagPhase(
      db as never,
      stepDef as never,
      current as never,
      ctx as never,
      params as never,
    );
  else if (seat === 'reviewer') await resolveReviewPhase(ra as never);
  else
    await ingestReviewRun(
      ra as never,
      issues[0] as never,
      { role: 'coder' } as never,
      { supersededAt: new Date(), errorMessage: null, exitCode: null } as never,
    );
  expect(rows).toHaveLength(seat === 'review-fix' ? 1 : 2);
  expect(sent).toHaveLength(rows.length);
  expect(inbox.peek).toHaveBeenCalledOnce();
  if (mode === 'on') expect(inbox.reserve).toHaveBeenCalledOnce();
  else inbox.checkDisabled();
  for (const [index, row] of rows.entries()) {
    const delivered = mode === 'on' && !miss && index === 0;
    checkReceipt(row, sent[index]!.spec, delivered);
    expect(row.prompt).toBe(delivered ? 'code\n\n' + notice.text : 'code');
    expect(sent[index]).toMatchObject({ invocationId: row.id, spec: { stdin: row.prompt } });
  }
}

it.each(switches)('delivers once across two DAG issues with %s', (mode) =>
  dispatchDag('issue', mode),
);
it.each(switches)('delivers once across two DAG reviewers with %s', (mode) =>
  dispatchDag('reviewer', mode),
);
it.each(switches)('delivers to the review fixer with %s', (mode) =>
  dispatchDag('review-fix', mode),
);
it.each(['issue', 'reviewer', 'review-fix'] as const)(
  'rebuilds the DAG %s after a conditional miss',
  (seat) => dispatchDag(seat, 'on', true),
);
