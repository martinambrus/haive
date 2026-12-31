import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CLI_DISPATCH_STEPS, SKIPPABLE_STEP_IDS } from '@haive/shared';
import {
  loadStepFlags,
  loadTaskStepFlags,
  resetStepFlagsCache,
  supportsAiFix,
  withTaskCustomSteps,
} from '../src/lib/step-flags.js';
import { buildUpcomingCliSteps, enrichStepsWithCliUsage } from '../src/routes/tasks/_helpers.js';
import { currentStepLabel } from '../src/routes/tasks/_step-label.js';
import { enrichStepsWithSkipFlag, isStepSkippable } from '../src/routes/tasks/_helpers.js';

const row = (stepId: string, over: Record<string, unknown> = {}) => ({
  stepId,
  source: 'core',
  title: `Title ${stepId}`,
  workflowType: 'workflow',
  dispatchesCli: false,
  dispatchesStepCli: false,
  allowSkip: false,
  providerSensitive: false,
  cliRoles: null,
  stepIndex: 0,
  composable: false,
  entry: null,
  ...over,
});

function fakeDb(rows: () => unknown[]) {
  const state = { selects: 0 };
  const db = {
    select: () => ({
      from: async () => {
        state.selects += 1;
        return rows();
      },
    }),
  };
  return { db: db as never, state };
}

beforeEach(() => resetStepFlagsCache());

describe('loadStepFlags', () => {
  it('enriches step rows with AI retry support separately from normal CLI use', async () => {
    const flags = await loadStepFlags(
      fakeDb(() => [
        row('module.fx.merge', { dispatchesCli: true }),
        row('deterministic'),
        row('06c-dag-execute', { dispatchesCli: true, dispatchesStepCli: true }),
      ]).db,
    );
    const fake = createFakeDb({ tasks: schema.tasks, taskDagPlans: schema.taskDagPlans });
    const steps = ['module.fx.merge', 'deterministic', '06c-dag-execute', 'unknown'].map(
      (stepId) => ({ id: stepId, stepId, status: 'failed' }),
    );
    const result = await enrichStepsWithSkipFlag(
      fake.db as never,
      flags,
      '00000000-0000-4000-8000-000000000001',
      steps,
    );
    expect(result.map((s) => s.supportsAiFix)).toEqual([false, true, false, false]);
  });

  it('withholds AI repair only for a knowledge revert refusal', async () => {
    const stepId = '01e-external-kb-sync';
    const flags = await loadStepFlags(
      fakeDb(() => [row(stepId, { dispatchesCli: true, dispatchesStepCli: true })]).db,
    );
    const fake = createFakeDb({ tasks: schema.tasks });
    const rows = [null, { type: 'knowledge_overlap' }].map((errorHint) => ({
      id: randomUUID(),
      stepId,
      status: 'failed',
      errorHint,
    }));
    const steps = await enrichStepsWithSkipFlag(fake.db as never, flags, randomUUID(), rows);
    expect(steps.map((s) => s.supportsAiFix)).toEqual([true, false]);
  });

  it('offers AI retry for a held DAG conflict and drops it when the issue merges', async () => {
    const stepId = '06c-dag-execute';
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskDagPlans: schema.taskDagPlans,
      taskDagLevels: schema.taskDagLevels,
      taskDagIssues: schema.taskDagIssues,
      cliInvocations: schema.cliInvocations,
    });
    const flags = await loadStepFlags(fakeDb(() => []).db);
    const taskId = randomUUID();
    const planId = randomUUID();
    const issueId = randomUUID();
    const taskStepId = randomUUID();
    fake.insert(schema.taskDagPlans, { id: planId, taskId, mode: 'dag', reviewEnabled: true });
    const levelId = randomUUID();
    fake.insert(schema.taskDagLevels, {
      id: levelId,
      dagPlanId: planId,
      level: 1,
      checkpointedAt: null,
    });
    fake.insert(schema.taskDagIssues, {
      id: issueId,
      dagPlanId: planId,
      taskId,
      level: 1,
      branchName: 'feature',
      issueKey: 'A',
      resolution: 'approved',
      mergeStatus: 'conflict',
    });
    const read = async () =>
      (
        await enrichStepsWithSkipFlag(fake.db as never, flags, taskId, [
          { id: taskStepId, stepId, status: 'failed' },
        ])
      )[0]!.supportsAiFix;
    expect(await read()).toBe(true);
    const fixInvocationId = randomUUID();
    fake.insert(schema.cliInvocations, {
      id: fixInvocationId,
      taskId,
      taskStepId,
      startedAt: new Date(),
      endedAt: new Date(),
    });
    fake.patch(schema.taskDagLevels, levelId, {
      mergeState: { fixInvocationId, activeConflict: 'A', conflictRetries: { A: 1 } },
    });
    expect(await read()).toBe(false);
    fake.patch(schema.taskDagPlans, planId, { autoResolveConflicts: true });
    expect(await read()).toBe(true);
    // The executor halts on a saved refusal even when Retry would refund this run.
    fake.patch(schema.cliInvocations, fixInvocationId, { providerFatalClass: 'content_filter' });
    expect(await read()).toBe(false);
    fake.patch(schema.cliInvocations, fixInvocationId, { providerFatalClass: 'server_error' });
    expect(await read()).toBe(true);
    // A consumed run is no longer superseded by Retry. Only a refunded fourth attempt fits.
    fake.patch(schema.taskDagLevels, levelId, {
      mergeState: { fixInvocationId, activeConflict: 'A', conflictRetries: { A: 4 } },
    });
    fake.patch(schema.cliInvocations, fixInvocationId, { consumedAt: new Date() });
    expect(await read()).toBe(false);
    fake.patch(schema.cliInvocations, fixInvocationId, { supersededAt: new Date() });
    expect(await read()).toBe(true);
    fake.patch(schema.taskDagIssues, issueId, { mergeStatus: 'resolved' });
    expect(await read()).toBe(false);
  });

  it('keys the catalog rows by step id', async () => {
    const { db } = fakeDb(() => [
      row('a', { allowSkip: true, stepIndex: 3 }),
      row('b', { cliRoles: [{ id: 'x', label: 'X' }], dispatchesStepCli: true }),
    ]);
    const flags = await loadStepFlags(db);
    expect([...flags.keys()].sort()).toEqual(['a', 'b']);
    expect(flags.get('a')).toMatchObject({ allowSkip: true, stepIndex: 3, cliRoles: null });
    expect(flags.get('b')).toMatchObject({
      dispatchesStepCli: true,
      cliRoles: [{ id: 'x', label: 'X' }],
    });
  });

  it('answers an id the catalog does not hold with nothing, so every default is the safe one', async () => {
    const flags = await loadStepFlags(fakeDb(() => [row('a')]).db);
    expect(flags.get('zz-unknown')).toBeUndefined();
    expect(enrichStepsWithCliUsage(flags, [{ stepId: 'zz-unknown' }])[0]!.usesCli).toBe(false);
    expect(
      currentStepLabel(
        [{ stepId: 'zz-unknown', round: 0, title: 'T', iterationCount: 4 }],
        'zz-unknown',
        0,
        flags,
      ),
    ).toBe('T (iter ×4)');
  });

  it('reads the table once within the window', async () => {
    const { db, state } = fakeDb(() => [row('a')]);
    await loadStepFlags(db);
    await loadStepFlags(db);
    expect(state.selects).toBe(1);
  });

  it('reads the table again once the window has passed', async () => {
    const { db, state } = fakeDb(() => [row('a')]);
    await loadStepFlags(db, 1_000);
    await loadStepFlags(db, 1_000 + 29_000);
    expect(state.selects).toBe(1);
    await loadStepFlags(db, 1_000 + 31_000);
    expect(state.selects).toBe(2);
  });

  it('never keeps an empty result', async () => {
    let rows: unknown[] = [];
    const { db, state } = fakeDb(() => rows);
    expect((await loadStepFlags(db)).size).toBeGreaterThan(0);
    rows = [row('a')];
    expect([...(await loadStepFlags(db)).keys()]).toEqual(['a']);
    expect(state.selects).toBe(2);
  });

  describe('a catalog the worker has not synced yet', () => {
    const skipId = SKIPPABLE_STEP_IDS[0]!;
    const cliStep = CLI_DISPATCH_STEPS.find((s) => s.workflowType === 'workflow')!;

    function expectStaticFlags(flags: Awaited<ReturnType<typeof loadStepFlags>>) {
      expect(flags.has('01-worktree-setup')).toBe(false);
      expect(flags.get(skipId)?.allowSkip).toBe(true);
      expect(flags.get(cliStep.id)).toMatchObject({
        dispatchesStepCli: true,
        stepIndex: CLI_DISPATCH_STEPS.indexOf(cliStep),
        composable: null,
      });
    }

    it('gives the static flags for an empty catalog, and does not keep them', async () => {
      const { db, state } = fakeDb(() => []);
      expectStaticFlags(await loadStepFlags(db));
      expectStaticFlags(await loadStepFlags(db));
      expect(state.selects).toBe(2);
    });

    it('gives the static flags while any row has no step index, and does not keep them', async () => {
      const { db, state } = fakeDb(() => [row('a'), row('b', { stepIndex: null })]);
      const flags = await loadStepFlags(db);
      expectStaticFlags(flags);
      expect(flags.has('a')).toBe(false);
      await loadStepFlags(db);
      expect(state.selects).toBe(2);
    });
  });

  it('lists the static upcoming steps for an empty catalog', async () => {
    const flags = await loadStepFlags(fakeDb(() => []).db);
    const db = {
      select: () => ({
        from: () => ({
          where: () => Object.assign(Promise.resolve([]), { orderBy: async () => [] }),
        }),
      }),
    } as never;
    const upcoming = await buildUpcomingCliSteps(db, flags, 'u', 't', 'workflow', []);
    expect(upcoming.length).toBeGreaterThan(0);
  });
});

describe('withTaskCustomSteps', () => {
  const entry = (slug: string, title: string) => ({
    slug,
    title,
    template: 'Do it',
    capabilities: [],
    timeoutMs: 300_000,
  });
  const customSteps = {
    'custom.t.first': entry('first', 'First step'),
    'custom.t.second': entry('second', 'Second step'),
  };
  const snapshot = ['a', 'custom.t.second', 'b', 'custom.t.first'];
  const owner = { type: 't', requiresRepository: false };

  it('answers custom ids from the task copy, at their snapshot position', async () => {
    const base = await loadStepFlags(fakeDb(() => [row('a'), row('b')]).db);
    const flags = withTaskCustomSteps(base, { ...owner, runListSnapshot: snapshot, customSteps });
    expect(supportsAiFix(flags, 'custom.t.second')).toBe(true);
    expect(flags.get('custom.t.second')).toMatchObject({
      stepId: 'custom.t.second',
      title: 'Second step',
      dispatchesStepCli: true,
      allowSkip: false,
      providerSensitive: false,
      cliRoles: null,
      stepIndex: 1,
      composable: { stepId: 'custom.t.second', requires: [], provides: [] },
    });
    expect(flags.get('custom.t.first')).toMatchObject({ title: 'First step', stepIndex: 3 });
    expect(flags.get('a')).toBe(base.get('a'));
  });

  it('never writes into the map it was given', async () => {
    const base = await loadStepFlags(fakeDb(() => [row('a')]).db);
    withTaskCustomSteps(base, { ...owner, runListSnapshot: snapshot, customSteps });
    expect(base.has('custom.t.first')).toBe(false);
    expect((await loadStepFlags(fakeDb(() => [row('a')]).db)).has('custom.t.first')).toBe(false);
  });

  it('returns the map itself for a task with no custom steps', async () => {
    const base = await loadStepFlags(fakeDb(() => [row('a')]).db);
    expect(
      withTaskCustomSteps(base, { ...owner, runListSnapshot: snapshot, customSteps: null }),
    ).toBe(base);
    expect(
      withTaskCustomSteps(base, { ...owner, runListSnapshot: snapshot, customSteps: {} }),
    ).toBe(base);
  });

  it('ignores a copy whose id is not in the snapshot', async () => {
    const base = await loadStepFlags(fakeDb(() => [row('a')]).db);
    const flags = withTaskCustomSteps(base, { ...owner, runListSnapshot: ['a'], customSteps });
    expect(flags.has('custom.t.first')).toBe(false);
  });

  it('keeps the flags of a copy whose tool no longer parses', async () => {
    const base = await loadStepFlags(fakeDb(() => [row('a')]).db);
    const tool = {
      name: 'bad_tool',
      description: 'd'.repeat(1025),
      action: 'http-get',
      url: 'https://api.example.com/v1/status',
    };
    const flags = withTaskCustomSteps(base, {
      ...owner,
      runListSnapshot: snapshot,
      customSteps: { 'custom.t.first': { ...entry('first', 'First step'), tools: [tool] } },
    });
    expect(flags.get('custom.t.first')).toMatchObject({
      title: 'First step',
      workflowType: 'custom',
      dispatchesStepCli: true,
      stepIndex: 3,
    });
  });

  it('still gives no flags to a copy whose template does not parse', async () => {
    const base = await loadStepFlags(fakeDb(() => [row('a')]).db);
    const flags = withTaskCustomSteps(base, {
      ...owner,
      runListSnapshot: snapshot,
      customSteps: { 'custom.t.first': { ...entry('first', 'First step'), template: '' } },
    });
    expect(flags.has('custom.t.first')).toBe(false);
  });

  it('shows the custom step in the upcoming list in snapshot order and keeps it unskippable', async () => {
    const base = await loadStepFlags(fakeDb(() => [row('a'), row('b')]).db);
    const task = { ...owner, runListSnapshot: snapshot, customSteps };
    const flags = withTaskCustomSteps(base, task);
    const db = {
      select: () => ({
        from: () => ({
          where: () => Object.assign(Promise.resolve([]), { orderBy: async () => [] }),
        }),
      }),
    } as never;
    const upcoming = await buildUpcomingCliSteps(db, flags, 'u', 't', 'tt-x', [], false, snapshot);
    expect(upcoming.map((s) => s.stepId)).toEqual(['custom.t.second', 'custom.t.first']);
    expect(enrichStepsWithCliUsage(flags, [{ stepId: 'custom.t.first' }])[0]!.usesCli).toBe(true);
    expect(isStepSkippable(flags, 'custom.t.first', task)).toBe(false);
  });
});

describe('withTaskCustomSteps and 01-worktree-setup', () => {
  const worktree = row('01-worktree-setup', {
    composable: true,
    entry: {
      stepId: '01-worktree-setup',
      label: 'Worktree setup',
      group: 'setup',
      dispatchesCli: false,
      requires: [{ needs: 'repository', reason: 'Cuts the worktree from the repository.' }],
      provides: ['worktree', 'clean-tree'],
    },
  });
  const pinned = (capabilities: string[]) => ({
    'custom.t.step': {
      slug: 'step',
      title: 'Step',
      template: 'Do it',
      capabilities,
      timeoutMs: 300_000,
    },
  });
  const snapshot = ['01-worktree-setup', 'custom.t.step'];
  const skippable = async (capabilities: string[]) => {
    const base = await loadStepFlags(fakeDb(() => [worktree]).db);
    const task = {
      type: 't',
      requiresRepository: true,
      runListSnapshot: snapshot,
      customSteps: pinned(capabilities),
    };
    return isStepSkippable(withTaskCustomSteps(base, task), '01-worktree-setup', task);
  };

  it('keeps the worktree step unskippable under a pinned step that writes files', async () => {
    expect(await skippable(['file_write'])).toBe(false);
  });

  it('lets the worktree step go under a pinned step that only reads', async () => {
    expect(await skippable(['tool_use'])).toBe(true);
  });
});

describe('a pinned step and the repository flag of its type', () => {
  const customSteps = (capabilities: string[] = []) => ({
    'custom.t.step': {
      slug: 'step',
      title: 'Step',
      template: 'Do it',
      capabilities,
      timeoutMs: 300_000,
    },
  });
  const snapshot = ['custom.t.step'];
  const needs = (flags: Awaited<ReturnType<typeof loadStepFlags>>) =>
    flags.get('custom.t.step')?.composable?.requires.map((r) => r.needs);

  describe('withTaskCustomSteps', () => {
    it('needs the repository when its type requires one, whether or not the task has one', async () => {
      const base = await loadStepFlags(fakeDb(() => [row('a')]).db);
      const task = {
        type: 't',
        repositoryId: null,
        requiresRepository: true,
        runListSnapshot: snapshot,
        customSteps: customSteps(),
      };
      expect(needs(withTaskCustomSteps(base, task))).toEqual(['repository']);
    });

    it('needs no repository when its type needs none, even for a task that has one', async () => {
      const base = await loadStepFlags(fakeDb(() => [row('a')]).db);
      const task = {
        type: 't',
        repositoryId: 'r1',
        requiresRepository: false,
        runListSnapshot: snapshot,
        customSteps: customSteps(),
      };
      expect(needs(withTaskCustomSteps(base, task))).toEqual([]);
    });
  });

  describe('loadTaskStepFlags', () => {
    function setup(definitions: Array<Record<string, unknown>>) {
      const fake = createFakeDb({
        stepCatalog: schema.stepCatalog,
        taskTypeDefinitions: schema.taskTypeDefinitions,
      });
      fake.insert(schema.stepCatalog, row('a'));
      for (const definition of definitions) fake.insert(schema.taskTypeDefinitions, definition);
      return fake.db as never;
    }
    const pinned = { type: 't', runListSnapshot: snapshot, customSteps: customSteps() };

    it('takes the flag from the definition of the type of the task', async () => {
      const needing = await loadTaskStepFlags(
        setup([{ slug: 't', requiresRepository: true }]),
        pinned,
      );
      expect(needs(needing)).toEqual(['repository']);
      resetStepFlagsCache();
      const free = await loadTaskStepFlags(
        setup([{ slug: 't', requiresRepository: false }]),
        pinned,
      );
      expect(needs(free)).toEqual([]);
    });

    it('reads the flag of the type of the task and of no other', async () => {
      const db = setup([
        { slug: 'other', requiresRepository: false },
        { slug: 't', requiresRepository: true },
      ]);
      expect(needs(await loadTaskStepFlags(db, pinned))).toEqual(['repository']);
    });

    it('reads no definition for a task that pinned no step', async () => {
      const { db, state } = fakeDb(() => [row('a')]);
      const flags = await loadTaskStepFlags(db, { ...pinned, customSteps: null });
      expect([...flags.keys()]).toEqual(['a']);
      expect(state.selects).toBe(1);
    });
  });
});
