import { createHash } from 'node:crypto';
import { schema } from '@haive/database';
import { expect, it, vi } from 'vitest';
import { resolveTaskDispatch } from '../src/orchestrator/dispatcher.js';
import {
  checkReceipt,
  notice,
  originalPromptHashes,
  originalPrompts,
  switches,
  watchInbox,
} from './support/claim-receipt.js';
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
  resolveTaskDispatch: vi.fn(
    async (
      _db: unknown,
      _task: string,
      req: { input: { prompt: string }; claimDispatch?: ClaimDispatch },
    ) => ({
      mode: 'cli',
      invocation: { kind: 'cli', spec: { stdin: req.input.prompt } },
      effectivePrompt: req.input.prompt,
      claimContext: grantFor(req.claimDispatch),
    }),
  ),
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
  augmentPromptWithLedger: async (_db: unknown, _task: string, prompt: string) => prompt,
}));
vi.mock('../src/step-engine/terseness-context.js', () => ({
  augmentPromptWithTerseness: async (prompt: string) => prompt,
}));
vi.mock('../src/step-engine/guidance-context.js', () => ({
  pendingGuidance: () => ({ [Symbol.asyncDispose]: async () => {} }),
  augmentDagCoderPromptWithLearnedGuidance: async (_db: unknown, _task: string, prompt: string) =>
    prompt,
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
  failure?: 'miss' | 'enqueue' | 'link',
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
  const dispatch = vi.mocked(resolveTaskDispatch).mockClear();
  const refusal = new Error('dispatch refused');
  const sent: { invocationId: string; spec: unknown }[] = [];
  const deps = {
    enqueueCliInvocation: async (job: (typeof sent)[number]) => {
      sent.push(job);
      if (failure === 'enqueue') throw refusal;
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
      values: (values: Record<string, unknown>) => {
        if (table === schema.dagAgentRuns && failure === 'link') throw refusal;
        return {
          returning: async () => {
            expect(table).toBe(schema.cliInvocations);
            const row = { ...values, id: 'run-' + rows.length };
            rows.push(row);
            return [row];
          },
        };
      },
    }),
  };
  const inbox = watchInbox(db as never, mode);
  if (failure === 'miss')
    inbox.reserve.mockRejectedValueOnce(new ClaimReservationMiss([notice.eventId]));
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
  async function run() {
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
  }
  if (failure === 'enqueue' || failure === 'link') {
    await expect(run()).rejects.toBe(refusal);
    expect(rows).toHaveLength(1);
    expect(sent).toHaveLength(failure === 'link' ? 0 : 1);
    expect(inbox.reserve).toHaveBeenCalledOnce();
    expect(inbox.release).toHaveBeenCalledExactlyOnceWith(db, taskId, rows[0]!.id);
    return;
  }
  await run();
  expect(rows).toHaveLength(seat === 'review-fix' ? 1 : 2);
  expect(sent).toHaveLength(rows.length);
  expect(inbox.peek).toHaveBeenCalledOnce();
  if (mode === 'on') expect(inbox.reserve).toHaveBeenCalledOnce();
  else inbox.checkDisabled();
  for (const [index, row] of rows.entries()) {
    const delivered = mode === 'on' && failure !== 'miss' && index === 0;
    if (delivered) {
      const request = dispatch.mock.calls[0]![2];
      expect(request.input).toMatchObject({ prompt: row.prompt });
      expect(request.hasClaimNotices).toBe(true);
      expect(request.claimDispatch).toBeUndefined();
    }
    checkReceipt(row, sent[index]!.spec, delivered);
    if (seat === 'issue')
      expect(row.prompt).toBe(originalPrompts.issue + (delivered ? '\n\n' + notice.text : ''));
    else {
      const prompt = String(row.prompt);
      const suffix = '\n\n' + notice.text;
      if (delivered) expect(prompt.endsWith(suffix)).toBe(true);
      const base = delivered ? prompt.slice(0, -suffix.length) : prompt;
      expect(createHash('sha256').update(base).digest('hex')).toBe(
        originalPromptHashes[seat][index],
      );
    }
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
  (seat) => dispatchDag(seat, 'on', 'miss'),
);

it.each(['issue', 'reviewer', 'review-fix'] as const)(
  'refunds the DAG %s reservation when enqueue fails',
  (seat) => dispatchDag(seat, 'on', 'enqueue'),
);
it.each(['reviewer', 'review-fix'] as const)(
  'refunds the DAG %s reservation when the agent link fails',
  (seat) => dispatchDag(seat, 'on', 'link'),
);
