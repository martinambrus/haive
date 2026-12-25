import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { changeFingerprint } from '../../../orchestrator/house-rules-dispatch.js';
import { createFakeDb } from '@haive/database/testing';
import { eq } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { stepRegistry } from '../../registry.js';
import { schema } from '@haive/database';
import { TaskCancelledError } from '@haive/shared/step';
import {
  ReopenStepFormError,
  type StepContext,
  type StepDefinition,
} from '../../step-definition.js';
import { gate2VerifyApprovalStep } from './09-gate-2-verify-approval.js';
import { gate3CommitStep } from './10-gate-3-commit.js';
import {
  loadVerificationFreshness,
  recordGate2Tree,
  stampVerificationStep,
  verificationFreshnessRows,
  VERIFICATION_TREE_EVENT,
  VERIFICATION_STAMP_WRITE_TIMEOUT_MS,
} from './_verification-stamps.js';
import { readGate3Tree } from './_gate3-tree.js';
import * as insightPages from './_insight-page.js';

const m = vi.hoisted(() => ({ fingerprint: vi.fn(), command: vi.fn() }));
vi.mock('./_gate-house-rules.js', async (original) => ({
  ...(await original<typeof import('./_gate-house-rules.js')>()),
  taskChangeFingerprint: m.fingerprint,
}));
vi.mock('../../task-ledger.js', async (original) => ({
  ...(await original<typeof import('../../task-ledger.js')>()),
  recordLedgerEntry: async () => {},
}));
vi.mock('./_check-runs.js', () => ({
  recordCheckRun: async (_ctx: unknown, _check: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock('../../../sandbox/step-command.js', () => ({
  runStepCommandInSandbox: m.command,
}));
vi.mock('./_app-runtime.js', async (original) => ({
  ...(await original<typeof import('./_app-runtime.js')>()),
  ensureAppServing: async () => ({ mode: 'none' }),
  withDdevProgress: async (_ctx: unknown, _label: string, run: () => Promise<unknown>) => run(),
}));
vi.mock('./_screenshots.js', async (original) => ({
  ...(await original<typeof import('./_screenshots.js')>()),
  resolveScreenshotRoot: async () => '/unused',
  ensureScreenshotsDir: async () => {},
  buildScreenshotManifest: async () => ({ count: 0 }),
}));
import { phase5VerifyStep } from './08-phase-5-verify.js';
import { testManagementStep } from './08b-test-management.js';
import { codeReviewStep } from './08c-code-review.js';
import { codeAuditStep } from './08c2-code-audit.js';
import { adversarialQaStep } from './08d-adversarial-qa.js';
import { browserVerifyStep } from './08a-browser-verify.js';
import { phase4ValidateStep } from './07b-phase-4-validate.js';
import { validateFormValues } from '@haive/shared';
const realSteps = [
  phase5VerifyStep,
  testManagementStep,
  codeReviewStep,
  codeAuditStep,
  adversarialQaStep,
  browserVerifyStep,
  phase4ValidateStep,
] as StepDefinition[];
const files = { files: ['a.ts'], total: 1, truncated: false };
const realArgs = [
  {
    detected: {
      workspacePath: '/unused',
      ddevMode: false,
      test: { kind: 'host', label: 'check', argv: ['check'] },
      lint: null,
      typecheck: null,
    },
    formValues: { runTest: true },
  },
  {
    detected: { workspacePath: '/unused', ddev: false, primary: 'vitest' },
    formValues: {},
    llmOutput: { tests_created: ['a.test.ts'], tests_updated: [], tests_deleted: [] },
  },
  {
    detected: {
      implementationFiles: files,
      level: 'none',
      dependencyPolicy: { drupal: false, drupalRoots: [], ownedPaths: [] },
    },
    agentMiningResults: [
      {
        agentId: 'peer-reviewer',
        status: 'done',
        invocationId: 'peer',
        output: { verdict: 'APPROVE', findings: [], positives: [] },
      },
      {
        agentId: 'security-code-reviewer',
        status: 'done',
        output: { verdict: 'SECURE', findings: [] },
      },
    ],
  },
  { detected: { implementationFiles: files }, llmOutput: { findings: [] } },
  {
    detected: { implementationFiles: files, level: 'poc' },
    agentMiningResults: [{ agentId: 'adversary', status: 'done', output: { findings: [] } }],
  },
  { detected: { available: true, mode: 'mcp' }, llmOutput: null },
  {
    detected: {
      worktreePath: '/unused',
      sandboxWorktreePath: '/unused',
      implementationFiles: files,
      dependencyPolicy: { drupal: false, drupalRoots: [], ownedPaths: [] },
      browserTesting: false,
    },
    llmOutput: { verdict: 'VALID', summary: 'fine', issues: [], dimensions: [] },
    llmInvocationId: '00000000-0000-4000-8000-000000000020',
  },
];
const taskId = '00000000-0000-4000-8000-000000000001';
const rowId = '00000000-0000-4000-8000-000000000002';
const clean = { ran: true, passed: true, command: 'check', output: '' };
const cases = [
  ['08-phase-5-verify', 'verify', { test: clean, lint: clean, typecheck: clean }],
  ['08b-test-management', 'tests', { testRun: clean, testsPassed: true }],
  ['08c-code-review', 'review', { reviewed: true }],
  ['08c2-code-audit', 'audit', { audited: true }],
  ['08d-adversarial-qa', 'qa', { ran: true }],
  ['08a-browser-verify', 'browser', { ran: true, skipped: false, source: 'tester' }],
  ['07b-phase-4-validate', 'validation', { source: 'validator' }],
] as const;

function fixture(stepId = '08c-code-review') {
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    taskStepAgentMinings: schema.taskStepAgentMinings,
    taskDagIssues: schema.taskDagIssues,
    users: schema.users,
    repositories: schema.repositories,
  });
  fake.insert(schema.tasks, {
    id: taskId,
    status: 'running',
    orchestrationEpoch: 0,
    userId: '00000000-0000-4000-8000-000000000010',
    currentStepId: stepId,
    currentRound: 0,
    deadAt: null,
  });
  fake.insert(schema.taskSteps, {
    id: rowId,
    taskId,
    stepId,
    round: 0,
    rerunGeneration: 0,
    iterationCount: 0,
    status: 'running',
    runSeq: 10,
    title: 'Code review',
  });
  const ctx = {
    db: fake.db,
    taskId,
    taskStepId: rowId,
    userId: '00000000-0000-4000-8000-000000000010',
    epoch: 0,
    round: 0,
    rerunGeneration: 0,
    logger: { warn: vi.fn(), info: vi.fn() },
    throwIfCancelled() {},
    emitProgress: vi.fn(async () => {}),
  } as unknown as StepContext;
  return { ...fake, ctx };
}
function synthetic(stepId: string, kind: (typeof cases)[number][1], output: unknown) {
  return stampVerificationStep(
    {
      metadata: {
        id: stepId,
        title: stepId,
        workflowType: 'workflow',
        index: 8,
        description: '',
        requiresCli: false,
      },
      llm: { requiredCapabilities: [], buildPrompt: () => 'check', prepare: async () => {} },
      agentMining: {
        requiredCapabilities: [],
        timeoutMs: 1000,
        selectAgents: async () => [{ agentId: 'peer', agentTitle: 'Peer', prompt: 'check' }],
      },
      apply: async () => output,
    } as StepDefinition,
    kind,
  );
}
async function complete(f: ReturnType<typeof fixture>, step: StepDefinition, kind = 'review') {
  const args = {
    detected: {},
    formValues: {},
    iteration: 0,
    previousIterations: [],
    llmOutput: null,
  };
  if (kind === 'review' || kind === 'qa') {
    await step.agentMining!.selectAgents({ ctx: f.ctx, ...args });
  } else if (kind === 'audit' || kind === 'browser') {
    await step.llm!.prepare!({ ctx: f.ctx, ...args });
  }
  await step.apply(f.ctx, {
    ...args,
    agentMiningResults: [{ agentId: 'peer', status: 'done' }],
  } as never);
  await f.db
    .update(schema.taskSteps)
    .set({ status: 'done', endedAt: new Date() })
    .where(eq(schema.taskSteps.id, rowId));
}
function gate2Form(freshness?: unknown) {
  return gate2VerifyApprovalStep.form!(
    {} as never,
    {
      verify: { test: clean, lint: clean, typecheck: clean },
      allPassed: true,
      validation: null,
      testManagement: null,
      browser: null,
      codeReview: null,
      codeAudit: null,
      adversarial: null,
      liveBrowser: null,
      runtimeSmoke: null,
      verificationFreshness: freshness,
    } as never,
  )!;
}
function gate3Form(freshness?: unknown) {
  return gate3CommitStep.form!(
    {} as never,
    {
      hasGit: true,
      workspacePath: '/repo',
      diffSummary: '',
      dirtyFiles: 1,
      diffArtifactPath: null,
      changedFileCount: 1,
      diffArtifactTruncated: false,
      verificationFreshness: freshness,
    } as never,
  )!;
}
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
beforeEach(() => {
  m.fingerprint.mockReset().mockResolvedValue('tree-A');
  m.command.mockReset().mockResolvedValue({ ran: true, exitCode: 0, output: 'passed' });
});

describe('verification tree stamps (observe only)', () => {
  it.each(cases.map((c, i) => [...c, i] as const))(
    'C7: %s writes a durable stamp of the tree read',
    async (id, kind, _output, i) => {
      const f = fixture(id);
      // Exercise the real read seams; the review seam has its own real-dispatch controls.
      if (kind === 'review' || kind === 'qa') {
        const step = kind === 'qa' ? realSteps[i]! : synthetic(id, kind, {});
        await step.agentMining!.selectAgents({
          ctx: f.ctx,
          detected: { ...realArgs[i]!.detected, spec: 'Spec', taskBrief: 'Task' },
          formValues: {},
          llmOutput: null,
        });
      } else if (kind === 'audit' || kind === 'browser' || kind === 'validation') {
        await realSteps[i]!.llm!.prepare!({
          ctx: f.ctx,
          detected: { ...realArgs[i]!.detected, spec: 'Spec' },
          formValues: {},
        } as never);
      }
      if (kind === 'audit' || kind === 'browser' || kind === 'qa' || kind === 'validation') {
        expect(
          f
            .rows(schema.taskEvents)
            .filter((e) => (e.payload as { phase: string }).phase === 'read'),
        ).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({
              phase: 'read',
              iteration: 0,
              changeFingerprint: 'tree-A',
            }),
          }),
        ]);
      }
      await realSteps[i]!.apply(f.ctx, {
        formValues: {},
        iteration: 0,
        previousIterations: [],
        ...realArgs[i],
      } as never);
      await f.db
        .update(schema.taskSteps)
        .set({ status: 'done', endedAt: new Date() })
        .where(eq(schema.taskSteps.id, rowId));
      const rows = await loadVerificationFreshness(f.ctx, async () => 'tree-B');
      expect(rows).toEqual(
        expect.arrayContaining([expect.objectContaining({ stepId: id, state: 'stale' })]),
      );
      const events = await f.db.select().from(schema.taskEvents);
      expect(
        events.filter((e) => (e.payload as { phase: string }).phase === 'completed'),
      ).toHaveLength(1);
      expect(events.every((e) => e.eventType === VERIFICATION_TREE_EVENT)).toBe(true);
      expect(m.fingerprint).toHaveBeenCalledTimes(2);
    },
  );

  it('D7: the real browser fixer prepare writes no read stamp', async () => {
    const f = fixture('08a-browser-verify');
    // As in the runner, omit iteration and read the row's durable loop cursor.
    await f.db
      .update(schema.taskSteps)
      .set({ iterationCount: 1 })
      .where(eq(schema.taskSteps.id, rowId));
    await browserVerifyStep.llm!.prepare!({
      ctx: f.ctx,
      detected: { ...realArgs[5]!.detected, spec: 'Spec' },
      formValues: {},
    } as never);
    expect(f.rows(schema.taskEvents)).toEqual([]);
    expect(m.fingerprint).not.toHaveBeenCalled();
  });

  it('07b: the fixer pass, an unparseable reply and an odd prepare attest nothing', async () => {
    const f = fixture('07b-phase-4-validate');
    const completed = () =>
      f
        .rows(schema.taskEvents)
        .filter((e) => (e.payload as { phase: string }).phase === 'completed');
    for (const patch of [{ iteration: 1 }, { llmOutput: 'not a verdict' }]) {
      await phase4ValidateStep.apply(f.ctx, {
        formValues: {},
        iteration: 0,
        previousIterations: [],
        ...realArgs[6],
        ...patch,
      } as never);
      expect(completed()).toEqual([]);
    }
    await f.db
      .update(schema.taskSteps)
      .set({ iterationCount: 1 })
      .where(eq(schema.taskSteps.id, rowId));
    m.fingerprint.mockClear();
    await phase4ValidateStep.llm!.prepare!({
      ctx: f.ctx,
      detected: { ...realArgs[6]!.detected },
      formValues: {},
    } as never);
    expect(f.rows(schema.taskEvents)).toEqual([]);
    expect(m.fingerprint).not.toHaveBeenCalled();
  });

  it('D3: a check artifact changes the tree during the check, then a later edit is stale', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'haive-check-artifact-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'test@test.local');
      git('config', 'user.name', 'Test');
      await writeFile(path.join(dir, 'a.ts'), 'base');
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      await writeFile(path.join(dir, 'a.ts'), 'implementation');
      const before = await changeFingerprint(dir, 'main');
      m.fingerprint.mockImplementation(() => changeFingerprint(dir, 'main'));
      m.command.mockImplementation(async () => {
        await writeFile(path.join(dir, 'check-artifact.txt'), 'own check output');
        return { ran: true, exitCode: 0, output: 'passed' };
      });
      const f = fixture('08-phase-5-verify');
      await phase5VerifyStep.apply(f.ctx, realArgs[0] as never);
      await f.db
        .update(schema.taskSteps)
        .set({ status: 'done' })
        .where(eq(schema.taskSteps.id, rowId));
      const completion = await changeFingerprint(dir, 'main');
      expect(completion).not.toBe(before);
      const rows = await loadVerificationFreshness(f.ctx, () => changeFingerprint(dir, 'main'));
      expect(rows).toEqual([
        expect.objectContaining({ state: 'changed_during_check', laterWriters: [] }),
      ]);
      expect(gate2Form(rows).statusSummary).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ statusLabel: 'CHANGED DURING THE CHECK' }),
        ]),
      );
      expect(f.rows(schema.taskEvents)[0]?.payload).toMatchObject({
        phase: 'completed',
        changeFingerprint: completion,
        preWork: { changeFingerprint: before },
      });
      await writeFile(path.join(dir, 'a.ts'), 'later edit');
      expect(
        (await loadVerificationFreshness(f.ctx, () => changeFingerprint(dir, 'main')))[0]?.state,
      ).toBe('stale');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('C1: an 08e writer after 08c is named at gate 2 without changing its decision', async () => {
    const f = fixture();
    await complete(f, synthetic('08c-code-review', 'review', { reviewed: true }));
    stepRegistry.override({
      metadata: {
        id: '08e-insights-triage',
        workflowType: 'workflow',
        title: 'Insights',
        index: 8.9,
        description: '',
        requiresCli: false,
      },
      editsCodeOrTests: true,
      apply: async () => ({}),
    });
    await f.db.insert(schema.taskSteps).values({
      id: '00000000-0000-4000-8000-000000000003',
      taskId,
      stepId: '08e-insights-triage',
      title: 'Apply insights',
      round: 0,
      runSeq: 11,
      rerunGeneration: 0,
      status: 'done',
      startedAt: new Date(Date.now() + 1000),
      endedAt: new Date(Date.now() + 2000),
    });
    const rows = await loadVerificationFreshness(f.ctx, async () => 'tree-B');
    const form = gate2Form(rows);
    expect(form.statusSummary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          statusLabel: 'STALE SINCE CHECK',
          detail: expect.stringContaining('08e-insights-triage'),
        }),
      ]),
    );
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'approve' });
  });

  it('D8: gate row detail is plain text and has no empty expansion', () => {
    const [row] = verificationFreshnessRows([
      {
        stepId: '08c-code-review',
        since: 'check',
        state: 'stale',
        laterWriters: ['08e-insights-triage'],
      },
    ]);
    expect(row?.detail).toContain('Later writing steps: 08e-insights-triage');
    expect(row?.detail).not.toContain('`');
    expect(row).not.toHaveProperty('defaultOpen');
  });

  it('C2: gate 3 compares the tree at the gate-2 decision, including without check stamps', async () => {
    const f = fixture('09-gate-2-verify-approval');
    await recordGate2Tree(f.ctx, 'approve');
    await f.db
      .update(schema.taskSteps)
      .set({ status: 'done' })
      .where(eq(schema.taskSteps.id, rowId));
    const rows = await loadVerificationFreshness(f.ctx, async () => 'manual-edit', {
      withGate2: true,
    });
    expect(gate3Form(rows).statusSummary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Tree since gate 2',
          statusLabel: 'STALE SINCE DECISION',
        }),
      ]),
    );
  });

  it('D2: gate 3 records the submit tree without changing the form or failing a submit on write failure', async () => {
    const f = fixture('10-gate-3-commit');
    const args = { detected: {}, formValues: { commit: false } } as never;
    const expected = { committed: false, commitSha: null, message: 'commit skipped' };
    m.fingerprint.mockResolvedValue('tree-at-submit');
    expect(await gate3CommitStep.apply(f.ctx, args)).toEqual(expected);
    expect(
      f.rows(schema.taskEvents).filter((r) => r.eventType !== 'change_size.delivered'),
    ).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          stepId: '10-gate-3-commit',
          phase: 'submit',
          apply: 'skip',
          changeFingerprint: 'tree-at-submit',
        }),
      }),
    ]);
    await f.db
      .update(schema.taskSteps)
      .set({ status: 'done' })
      .where(eq(schema.taskSteps.id, rowId));
    expect(
      await loadVerificationFreshness(f.ctx, async () => 'later', { withGate2: true }),
    ).toEqual([]);
    f.ctx.db = {
      ...f.ctx.db,
      transaction: async () => {
        throw new Error('store unavailable');
      },
    } as never;
    expect(await gate3CommitStep.apply(f.ctx, args)).toEqual(expected);
    expect(f.ctx.logger.warn).toHaveBeenCalled();
  });

  describe('gate 3 submit stamp', () => {
    const submits = (f: ReturnType<typeof fixture>) =>
      f
        .rows(schema.taskEvents)
        .map((e) => e.payload as { phase?: string; apply?: string; changeFingerprint?: unknown })
        .filter((p) => p.phase === 'submit');
    const runGit = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
    // One committed seed repository, copied per test (testing.md: fixtures are built once).
    let seed = '';
    beforeAll(async () => {
      seed = await mkdtemp(path.join(tmpdir(), 'haive-submit-seed-'));
      runGit(seed, 'init', '-q', '-b', 'main');
      runGit(seed, 'config', 'user.email', 'test@test.local');
      runGit(seed, 'config', 'user.name', 'Test');
      await writeFile(path.join(seed, 'a.ts'), 'base');
      runGit(seed, 'add', '-A');
      runGit(seed, 'commit', '-q', '-m', 'base');
    });
    afterAll(async () => {
      if (seed) await rm(seed, { recursive: true, force: true });
    });
    /** A gate-3 row with a stored check stamp, and a repository holding one uncommitted edit. */
    async function submitting() {
      const f = fixture('08c-code-review');
      await complete(f, synthetic('08c-code-review', 'review', { reviewed: true }));
      await f.db
        .update(schema.tasks)
        .set({ currentStepId: '10-gate-3-commit' })
        .where(eq(schema.tasks.id, taskId));
      const gate = '00000000-0000-4000-8000-000000000004';
      await f.db.insert(schema.taskSteps).values({
        id: gate,
        taskId,
        stepId: '10-gate-3-commit',
        title: 'Commit',
        round: 0,
        rerunGeneration: 0,
        status: 'running',
      });
      f.ctx.taskStepId = gate;
      const dir = await mkdtemp(path.join(tmpdir(), 'haive-submit-stamp-'));
      dirs.push(dir);
      await cp(seed, dir, { recursive: true });
      const git = (...args: string[]) => runGit(dir, ...args);
      await writeFile(path.join(dir, 'a.ts'), 'implementation');
      const submit = (formValues: Record<string, unknown>, tree?: unknown) =>
        gate3CommitStep.apply(f.ctx, {
          detected: { hasGit: true, workspacePath: dir, tree },
          formValues,
          iteration: 0,
          previousIterations: [],
        } as never);
      m.fingerprint.mockClear();
      return { f, dir, git, submit };
    }
    const commit = { commit: true, commitMessage: 'feat: x' };

    it('writes nothing and reads nothing on a page flip', async () => {
      const { f, submit } = await submitting();
      const flip = vi
        .spyOn(insightPages, 'changeInsightPage')
        .mockRejectedValueOnce(new Error('page flipped'));
      await expect(submit({ commit: false })).rejects.toThrow('page flipped');
      flip.mockRestore();
      expect(submits(f)).toEqual([]);
      expect(m.fingerprint).not.toHaveBeenCalled();
    });

    it('reads the tree once for a commit, marked commit', async () => {
      const { f, submit } = await submitting();
      expect((await submit(commit)).committed).toBe(true);
      expect(submits(f)).toEqual([expect.objectContaining({ apply: 'commit' })]);
      expect(m.fingerprint).toHaveBeenCalledTimes(1);
    });

    it('marks a submit the tree re-check refuses', async () => {
      const { f, dir, submit } = await submitting();
      const tree = await readGate3Tree(dir, null);
      await writeFile(path.join(dir, 'a.ts'), 'edited while parked');
      await expect(submit(commit, tree)).rejects.toBeInstanceOf(ReopenStepFormError);
      expect(submits(f)).toEqual([expect.objectContaining({ apply: 'refused' })]);
    });

    it.each([
      ['commits', commit, true],
      ['skips', { commit: false }, false],
    ])('a failing tree read still %s and stores null', async (_name, values, committed) => {
      const { f, submit } = await submitting();
      m.fingerprint.mockRejectedValue(new Error('read failed'));
      expect((await submit(values)).committed).toBe(committed);
      expect(submits(f)).toEqual([expect.objectContaining({ changeFingerprint: null })]);
    });

    it('stops before staging when cancelled during the read', async () => {
      const { f, git, submit } = await submitting();
      let cancelled = false;
      f.ctx.throwIfCancelled = () => {
        if (cancelled) throw new TaskCancelledError();
      };
      m.fingerprint.mockImplementation(async () => {
        cancelled = true;
        return 'tree-A';
      });
      const head = git('rev-parse', 'HEAD');
      await expect(submit(commit)).rejects.toBeInstanceOf(TaskCancelledError);
      expect(submits(f)).toEqual([]);
      expect(git('diff', '--cached', '--name-only')).toBe('');
      expect(git('rev-parse', 'HEAD')).toBe(head);
    });
  });

  it('C3: an unchanged tree adds no gate copy; an empty history does not read the tree', async () => {
    const f = fixture();
    const read = vi.fn(async () => 'tree-A');
    expect(await loadVerificationFreshness(f.ctx, read)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    await complete(f, synthetic('08c-code-review', 'review', { reviewed: true }));
    const rows = await loadVerificationFreshness(f.ctx, read);
    expect(verificationFreshnessRows(rows)).toEqual([]);
    expect(gate2Form(rows)).toEqual(gate2Form());
  });

  it.each(['check', 'gate'])('C4: a null %s fingerprint is unknown', async (which) => {
    const f = fixture();
    if (which === 'check') m.fingerprint.mockResolvedValue(null);
    await complete(f, synthetic('08c-code-review', 'review', { reviewed: true }));
    const rows = await loadVerificationFreshness(f.ctx, async () =>
      which === 'gate' ? null : 'tree-A',
    );
    expect(rows).toEqual([expect.objectContaining({ state: 'unknown' })]);
    expect(verificationFreshnessRows(rows)[0]).toMatchObject({ statusLabel: 'UNKNOWN' });
  });

  it('C4b: a failed gate fingerprint read is unknown, and throws under allRounds', async () => {
    const f = fixture();
    await complete(f, synthetic('08c-code-review', 'review', { reviewed: true }));
    const read = async (): Promise<string | null> => {
      throw new Error('db down');
    };
    expect(await loadVerificationFreshness(f.ctx, read)).toEqual([
      expect.objectContaining({ state: 'unknown' }),
    ]);
    await expect(loadVerificationFreshness(f.ctx, read, { allRounds: true })).rejects.toThrow(
      'db down',
    );
  });

  it('C4c: a cancel during any tree read propagates, never a warning or an unknown', async () => {
    const cancelled = new TaskCancelledError();
    const f = fixture();
    await complete(f, synthetic('08c-code-review', 'review', { reviewed: true }));
    const read = async (): Promise<string | null> => {
      throw cancelled;
    };
    await expect(loadVerificationFreshness(f.ctx, read)).rejects.toBe(cancelled);
    m.fingerprint.mockRejectedValue(cancelled);
    await expect(recordGate2Tree(f.ctx, 'approve')).rejects.toBe(cancelled);
    const g = fixture('08c2-code-audit');
    await expect(
      synthetic('08c2-code-audit', 'audit', { audited: true }).llm!.prepare!({
        ctx: g.ctx,
        detected: {},
        formValues: {},
      }),
    ).rejects.toBe(cancelled);
    expect(g.rows(schema.taskEvents)).toEqual([]);
  });

  it('reads back the stamp of a check outside any list of ids', async () => {
    const f = fixture('99-synthetic-check');
    await complete(f, synthetic('99-synthetic-check', 'review', { reviewed: true }));
    expect(await loadVerificationFreshness(f.ctx, async () => 'tree-B')).toEqual([
      expect.objectContaining({ stepId: '99-synthetic-check', state: 'stale' }),
    ]);
  });

  it('C5: Retry clears output but a new generation stamp clears staleness', async () => {
    const f = fixture();
    const step = synthetic('08c-code-review', 'review', { reviewed: true });
    await complete(f, step);
    expect((await loadVerificationFreshness(f.ctx, async () => 'tree-B'))[0]?.state).toBe('stale');
    await f.db
      .update(schema.taskSteps)
      .set({ status: 'running', output: null, rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, rowId));
    f.ctx.rerunGeneration = 1;
    m.fingerprint.mockResolvedValue('tree-B');
    await complete(f, step);
    expect(
      verificationFreshnessRows(await loadVerificationFreshness(f.ctx, async () => 'tree-B')),
    ).toEqual([]);
    expect((await f.db.select().from(schema.taskEvents)).length).toBeGreaterThan(1);
  });

  it('C6: a pre-deploy parked schema has no new required fields and still submits', async () => {
    const form = gate2Form();
    expect(validateFormValues(form, { decision: 'reject', feedback: 'fix' })).toMatchObject({
      success: true,
      data: { decision: 'reject' },
    });
    expect(form.statusSummary?.some((r) => r.statusLabel === 'STALE SINCE CHECK')).toBe(false);
    const f = fixture('09-gate-2-verify-approval');
    const out = await gate2VerifyApprovalStep.apply(f.ctx, {
      detected: {},
      formValues: { decision: 'reject', feedback: 'fix' },
    } as never);
    expect(out).toMatchObject({ decision: 'reject', feedback: 'fix' });
    const oldCommitForm = gate3Form();
    expect(validateFormValues(oldCommitForm, { commit: false })).toMatchObject({
      success: true,
      data: { commit: false },
    });
    expect(
      await gate3CommitStep.apply(f.ctx, { detected: {}, formValues: { commit: false } } as never),
    ).toMatchObject({ committed: false, message: 'commit skipped' });
  });

  it('retains the pre-work tree and compares completion after a concurrent edit', async () => {
    const f = fixture();
    const step = synthetic('08c-code-review', 'review', { reviewed: true });
    await step.agentMining!.selectAgents({
      ctx: f.ctx,
      detected: {},
      formValues: {},
      llmOutput: null,
    });
    m.fingerprint.mockResolvedValue('tree-B');
    await step.apply(f.ctx, {
      detected: {},
      formValues: {},
      iteration: 0,
      previousIterations: [],
      llmOutput: null,
    } as never);
    await f.db
      .update(schema.taskSteps)
      .set({ status: 'done' })
      .where(eq(schema.taskSteps.id, rowId));
    expect((await loadVerificationFreshness(f.ctx, async () => 'tree-B'))[0]?.state).toBe(
      'changed_during_check',
    );
    expect(m.fingerprint).toHaveBeenCalledTimes(2);
  });
  it('keeps check rounds separate, and compares a gate-2 decision across a late-editor round', async () => {
    const f = fixture('09-gate-2-verify-approval');
    await recordGate2Tree(f.ctx, 'approve');
    await f.db
      .update(schema.taskSteps)
      .set({ status: 'done' })
      .where(eq(schema.taskSteps.id, rowId));
    f.ctx.round = 1;
    const rows = await loadVerificationFreshness(f.ctx, async () => 'tree-B', { withGate2: true });
    expect(rows).toEqual([expect.objectContaining({ since: 'decision', state: 'stale' })]);
    expect(await loadVerificationFreshness(f.ctx, async () => 'tree-B')).toEqual([]);
  });

  it.each(['skipped', 'pending', 'running'])(
    'adds nothing for a %s check after reset',
    async (status) => {
      const f = fixture();
      await complete(f, synthetic('08c-code-review', 'review', { reviewed: true }));
      await f.db
        .update(schema.taskSteps)
        .set({ status: status as 'skipped' })
        .where(eq(schema.taskSteps.id, rowId));
      const read = vi.fn(async () => 'tree-B');
      expect(await loadVerificationFreshness(f.ctx, read)).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('an invocation with no pre-work stamp measures completion and reads unknown', async () => {
    const f = fixture();
    await synthetic('08c-code-review', 'review', { reviewed: true }).apply(f.ctx, {
      detected: {},
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
    await f.db
      .update(schema.taskSteps)
      .set({ status: 'done' })
      .where(eq(schema.taskSteps.id, rowId));
    const rows = await loadVerificationFreshness(f.ctx, async () => 'tree-A');
    expect(rows[0]?.state).toBe('unknown');
    expect(verificationFreshnessRows(rows)[0]?.detail).toBe(
      'The tree could not be compared, or no read of it before the check exists; freshness is unknown.',
    );
    expect((await loadVerificationFreshness(f.ctx, async () => 'tree-B'))[0]?.state).toBe('stale');
    expect(m.fingerprint).toHaveBeenCalledTimes(1);
  });

  it('a verify check whose pre-work read failed reads unknown, not fresh', async () => {
    const f = fixture('08-phase-5-verify');
    m.fingerprint.mockRejectedValueOnce(new Error('read failed'));
    await complete(f, synthetic('08-phase-5-verify', 'verify', { test: clean }), 'verify');
    expect((await loadVerificationFreshness(f.ctx, async () => 'tree-A'))[0]?.state).toBe(
      'unknown',
    );
  });

  it('D5: pins the production statement bound and accepts a small injected bound', async () => {
    expect(VERIFICATION_STAMP_WRITE_TIMEOUT_MS).toBe(5000);
    const f = fixture('09-gate-2-verify-approval');
    const statements: string[] = [];
    const transact = f.ctx.db.transaction.bind(f.ctx.db);
    f.ctx.db = {
      ...f.ctx.db,
      transaction: (run) =>
        transact(async (tx) => {
          const execute = tx.execute.bind(tx);
          tx.execute = (query) => {
            statements.push(new PgDialect().sqlToQuery(query as never).sql);
            return execute(query);
          };
          return run(tx);
        }),
    } as StepContext['db'];
    await recordGate2Tree(f.ctx, 'approve');
    await recordGate2Tree(f.ctx, 'reject', { statementTimeoutMs: 7 });
    expect(statements).toEqual([
      "SET LOCAL statement_timeout = '5000ms'",
      "SET LOCAL statement_timeout = '7ms'",
    ]);
    expect(f.rows(schema.taskEvents)).toHaveLength(2);
  });

  it.each([
    ['current step', { currentStepId: 'another-step' }],
    ['dead task', { deadAt: new Date() }],
    ['user', { userId: '00000000-0000-4000-8000-000000000011' }],
    ['round', { currentRound: 1 }],
    ['epoch', { orchestrationEpoch: 1 }],
  ])('D4: refuses a stale %s observation', async (_label, patch) => {
    const f = fixture('09-gate-2-verify-approval');
    await f.db.update(schema.tasks).set(patch).where(eq(schema.tasks.id, taskId));
    await recordGate2Tree(f.ctx, 'approve');
    expect(f.rows(schema.taskEvents)).toEqual([]);
  });

  it('a stale generation cannot publish an observation onto a retried check', async () => {
    const f = fixture();
    const step = synthetic('08c-code-review', 'review', { reviewed: true });
    await step.agentMining!.selectAgents({
      ctx: f.ctx,
      detected: {},
      formValues: {},
      llmOutput: null,
    });
    await f.db
      .update(schema.taskSteps)
      .set({ rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, rowId));
    await step.apply(f.ctx, { detected: {}, formValues: {}, iteration: 0, previousIterations: [] });
    expect(
      f
        .rows(schema.taskEvents)
        .filter((e) => (e.payload as { phase: string }).phase === 'completed'),
    ).toEqual([]);
  });

  it('observation write failure leaves the check result and gate decision unchanged', async () => {
    const f = fixture();
    f.ctx.db = {
      ...f.ctx.db,
      transaction: async () => {
        throw new Error('store unavailable');
      },
    } as never;
    const expected = { test: clean };
    expect(
      await synthetic('08-phase-5-verify', 'verify', expected).apply(f.ctx, {
        detected: {},
        formValues: {},
        iteration: 0,
        previousIterations: [],
      }),
    ).toBe(expected);
    await expect(recordGate2Tree(f.ctx, 'approve')).resolves.toBeUndefined();
    expect(f.ctx.logger.warn).toHaveBeenCalled();
  });

  it('partial mining retries retain the original read and do not fingerprint a reused wave twice', async () => {
    const f = fixture();
    const step = synthetic('08c-code-review', 'review', { reviewed: true });
    await step.agentMining!.selectAgents({
      ctx: f.ctx,
      detected: {},
      formValues: {},
      llmOutput: null,
    });
    m.fingerprint.mockResolvedValue('tree-B');
    await step.agentMining!.selectAgents({
      ctx: f.ctx,
      detected: {},
      formValues: {},
      llmOutput: null,
    });
    await step.apply(f.ctx, { detected: {}, formValues: {}, iteration: 0, previousIterations: [] });
    await f.db
      .update(schema.taskSteps)
      .set({ status: 'done' })
      .where(eq(schema.taskSteps.id, rowId));
    expect((await loadVerificationFreshness(f.ctx, async () => 'tree-B'))[0]?.state).toBe(
      'changed_during_check',
    );
    expect(m.fingerprint).toHaveBeenCalledTimes(2);
  });
});
