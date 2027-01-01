import { selectClaimBatch } from './dag-claim-batches.js';
vi.mock('./steps/workflow/_fix-attempts.js', async (original) => ({
  ...(await original<typeof import('./steps/workflow/_fix-attempts.js')>()),
  loadAttempts: async () => [],
  recordAttempt: async () => {},
  observeAttempts: async (db: unknown, _id: string, fn: (tx: unknown) => unknown) => fn(db),
  finalizeAttempts: async () => {},
  withAttemptOwner: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { configService, logger } from '@haive/shared';
import { refreshClaimActualFiles, repairSprintClaimBeforeImplementation } from './task-claims.js';
import { resolveDagPhase, resolveEscalationPhase } from './dag-executor.js';
import { resolveTaskDispatch } from '../orchestrator/dispatcher.js';
import { gitRun } from '../repo/git-exec.js';
import { readSuppliedClaimDrops } from './claim-drop-evidence.js';
import {
  openMerge,
  abortOtherMerge,
  abortMerge,
  mergeOpenFor,
  relocateFixerChanges,
  completeMergeHostSide,
} from './git-merge.js';
// Claim Git/SQL and cancellation have dedicated controls; these contexts model DAG outcomes.
vi.mock('./task-claims.js', async (original) => ({
  ...(await original<typeof import('./task-claims.js')>()),
  refreshClaimActualFiles: vi.fn(),
}));
const waiterChanges = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  readWaiterChanges: async () => waiterChanges.list,
}));
vi.mock('./claim-drop-evidence.js', () => ({ readSuppliedClaimDrops: vi.fn() }));

vi.mock('./steps/workflow/_fix-test-store.js', () => ({
  beginFixTestCapture: vi.fn(),
  finishFixTestCapture: vi.fn(),
}));

vi.mock('../orchestrator/dispatcher.js', () => ({ resolveTaskDispatch: vi.fn() }));
vi.mock('../repo/git-exec.js', async (original) => ({
  ...(await original<typeof import('../repo/git-exec.js')>()),
  gitRun: vi.fn(),
}));
vi.mock('./git-merge.js', async (original) => ({
  ...(await original<typeof import('./git-merge.js')>()),
  openMerge: vi.fn(),
  abortOtherMerge: vi.fn(),
  abortMerge: vi.fn(),
  mergeOpenFor: vi.fn(),
  relocateFixerChanges: vi.fn(),
  completeMergeHostSide: vi.fn(),
}));
vi.mock('./left-open-merge.js', async (original) => ({
  ...(await original<typeof import('./left-open-merge.js')>()),
  peekOpenMerge: async () => null,
}));
vi.mock('../project-state/branch-revert.js', async (original) => ({
  ...(await original<typeof import('../project-state/branch-revert.js')>()),
  putBackProjections: async () => [],
}));
vi.mock('../secrets/user-git-identity.js', () => ({ resolveGitEnv: async () => ({}) }));
vi.mock('./steps/workflow/_dependency-policy.js', () => ({
  assertDependencyCommitSafe: async () => {},
}));
vi.mock('./steps/workflow/_gitlink-registration.js', async (original) => ({
  ...(await original<typeof import('./steps/workflow/_gitlink-registration.js')>()),
  unregisteredGitlinks: async () => [],
}));
vi.mock('./steps/workflow/_spec-artifact.js', async (original) => ({
  ...(await original<typeof import('./steps/workflow/_spec-artifact.js')>()),
  resolveSpecView: async () => ({ text: '', condensed: false }),
}));
vi.mock('./task-ledger.js', () => ({
  augmentPromptWithLedger: async (_db: unknown, _task: unknown, p: string) => p,
  recordLedgerEntry: vi.fn(),
}));
vi.mock('./terseness-context.js', () => ({ augmentPromptWithTerseness: async (p: string) => p }));
vi.mock('./attachments-context.js', () => ({ augmentPromptWithAttachments: async () => '' }));
vi.mock('../attachments/expand-archives.js', () => ({ ensureArchivesExpanded: async () => {} }));
vi.mock('./steps/workflow/_task-meta.js', () => ({
  loadTaskMeta: async () => ({ title: 'Task', description: '' }),
}));
vi.mock('./steps/workflow/_plan-impact.js', () => ({
  loadPlanImpactContext: async () => null,
  planImpactBlock: () => '',
}));
vi.mock('../sandbox/sandbox-kill.js', () => ({ killCliSandboxesForTask: async () => {} }));

const integrationFixture = vi.hoisted(() => ({ path: '/repo/integration' }));
vi.mock('./steps/onboarding/_helpers.js', async (original) => ({
  ...(await original<typeof import('./steps/onboarding/_helpers.js')>()),
  loadPreviousStepOutput: async () => ({
    output: {
      worktreePath: integrationFixture.path,
      branchName: 'feature',
      sandboxWorktreePath: integrationFixture.path,
    },
  }),
}));

vi.mock('../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/ddev-runner.js')>()),
  closeRunnerExtraTabs: async () => 0,
  restoreRunnerBrowserWindow: async () => 0,
}));

const success = { code: 0, stdout: '', stderr: '' };
const dispatch = () =>
  ({ mode: 'cli', providerId: 'provider', invocation: { kind: 'cli', spec: {} } }) as never;
function issue(key: string, patch = {}) {
  return {
    id: key,
    issueKey: key,
    dagPlanId: 'plan',
    taskId: 'task',
    level: 0,
    title: key,
    outcome: 'completed',
    resolution: null,
    mergeStatus: null,
    mergedAt: null,
    branchName: `feature--${key}`,
    worktreePath: `/repo/${key}`,
    sandboxWorktreePath: `/repo/${key}`,
    cliInvocationId: null,
    concerns: '',
    errorMessage: null,
    dependsOn: [],
    debtItems: [],
    similarSites: [],
    filesModified: [],
    estimatedFiles: [],
    specSections: [],
    acceptanceCriteria: [],
    innerIteration: 0,
    advisorInvocations: 0,
    lastAdvisorAction: null,
    reviewInfraRetries: 0,
    infraRetries: 0,
    ...patch,
  };
}
type Row = Record<string, any>;
// Evaluate equality binds on their column encoders, rather than ignoring query scope.
function matches(cond: any, row: Row): boolean {
  if (!cond?.queryChunks) return true;
  const chunks = cond.queryChunks;
  const col = chunks.find((x: any) => x?.table && typeof x.name === 'string');
  const param = chunks.find((x: any) => x && 'encoder' in x && 'value' in x);
  if (col && param) {
    const key = Object.keys(col.table).find((k) => col.table[k] === col)!;
    return row[key] === param.value;
  }
  return chunks.every((x: any) => !x?.queryChunks || matches(x, row));
}
function fixture(rows: Row[], review = false) {
  const plan: Row = {
    id: 'plan',
    taskId: 'task',
    mode: 'dag',
    reviewEnabled: review,
    levels: [...new Set(rows.map((i) => i.level))].map((l) =>
      rows.filter((i) => i.level === l).map((i) => i.issueKey),
    ),
    autoResolveConflicts: false,
    replannerInvocationId: null,
    replannerInvocations: 0,
  };
  const levels = plan.levels.map((_: unknown, level: number) => ({
    id: `level-${level}`,
    dagPlanId: 'plan',
    level,
    checkpointedAt: null,
    mergeState: null,
  }));
  const step: Row = {
    id: 'step',
    taskId: 'task',
    stepId: '06c-dag-execute',
    rerunGeneration: 0,
    status: 'running',
    round: 0,
  };
  const planner: Row = {
    id: 'planner',
    taskId: 'task',
    stepId: '06b-sprint-planning',
    status: 'done',
    rerunGeneration: 0,
    output: {
      claimAdmission: {
        version: 1,
        planningGeneration: 'generation',
        sourceGeneration: 0,
        state: 'verified',
        claimWritten: true,
        units: rows.map((r) => ({
          kind: 'dag_issue',
          key: r.issueKey,
          files: [r.issueKey + '.ts'],
          incomplete: false,
        })),
      },
    },
  };
  plan.taskStepId = planner.id;
  const edges: Row[] = [];
  const invocations: Row[] = [];
  const runs: Row[] = [];
  const events: Row[] = [];
  const tables = new Map<unknown, Row[]>([
    [schema.taskDagIssues, rows],
    [schema.taskDagLevels, levels],
    [schema.taskDagPlans, [plan]],
    [schema.cliInvocations, invocations],
    [schema.dagAgentRuns, runs],
    [schema.taskEvents, events],
    [schema.taskSteps, [step, planner]],
    [schema.taskClaimDependencies, edges],
    [
      schema.tasks,
      [
        {
          id: 'task',
          userId: 'user',
          currentStepId: '06c-dag-execute',
          currentRound: 0,
          orchestrationEpoch: 0,
          status: 'running',
          deadAt: null,
        },
      ],
    ],
  ]);
  let fault: ((table: unknown, patch: Row) => void) | undefined;
  const checkpoints: string[] = [];
  const operations: { kind: 'lock' | 'write'; table: unknown }[] = [];
  const db: any = {
    transaction: async (fn: any) => {
      const snapshot = [...tables].map(([t, rs]) => [t, structuredClone(rs)] as const);
      try {
        return await fn(db);
      } catch (e) {
        for (const [t, rs] of snapshot) {
          const target = tables.get(t)!;
          target.forEach((r, i) => {
            if (rs[i]) {
              for (const k of Object.keys(r)) delete r[k];
              Object.assign(r, rs[i]);
            }
          });
          target.splice(rs.length);
        }
        throw e;
      }
    },
    query: new Proxy(
      {},
      {
        get: (_, name) => ({
          findMany: name === 'taskEvents' ? async () => events : async () => [],
          findFirst: async (opts: any) => {
            if (name === 'taskDagPlans') {
              const columns = opts?.columns ?? {};
              const included = Object.keys(columns).filter((key) => columns[key] === true);
              const keys = included.length ? included : Object.getOwnPropertyNames(plan);
              return Object.fromEntries(
                keys.filter((key) => columns[key] !== false).map((key) => [key, plan[key]]),
              );
            }
            if (name === 'taskClaims') return { taskId: 'task' };
            if (name === 'tasks')
              return { ...tables.get(schema.tasks)![0], type: 'workflow', repositoryId: 'repo' };
            if (name === 'cliInvocations') return invocations.find((i) => matches(opts.where, i));
            if (name === 'taskSteps') return [step, planner].find((r) => matches(opts.where, r));
            return undefined;
          },
        }),
      },
    ),
    select: (_cols: Row | undefined) => ({
      from: (table: unknown) => {
        let cond: unknown;
        let take = Infinity;
        const c: any = {
          where: (x: unknown) => {
            cond = x;
            return c;
          },
          orderBy: () => c,
          limit: (n: number) => {
            take = n;
            return c;
          },
          for: async () => {
            operations.push({ kind: 'lock', table });
            return table === schema.taskSteps
              ? ['pending', 'failed', 'skipped'].includes(step.status)
                ? []
                : [{ id: 'step' }]
              : (tables.get(table) ?? []).filter((r) => matches(cond, r)).map((r) => ({ ...r }));
          },
          then: (ok: any, no: any) =>
            Promise.resolve(
              (tables.get(table) ?? [])
                .filter((r) => matches(cond, r))
                .slice(0, take)
                .map((r) => {
                  return { ...r };
                }),
            ).then(ok, no),
        };
        return c;
      },
    }),
    update: (table: unknown) => ({
      set: (patch: Row) => ({
        where: (cond: unknown) => {
          const apply = () => {
            operations.push({ kind: 'write', table });
            if (
              table === schema.taskSteps &&
              ['pending', 'failed', 'skipped'].includes(step.status)
            )
              return [];
            const selected = (tables.get(table) ?? []).filter((r) => matches(cond, r));
            for (const r of selected) {
              Object.assign(r, patch);
              if (patch.checkpointedAt) checkpoints.push(r.id);
            }
            fault?.(table, patch);
            return selected;
          };
          return {
            returning: async () => apply(),
            then: (ok: any, no: any) => Promise.resolve().then(apply).then(ok, no),
          };
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (v: Row) => {
        const apply = () => {
          const r = { id: `inv-${invocations.length}`, ...v };
          tables.get(table)!.push(r);
          return [r];
        };
        return {
          returning: async () => apply(),
          then: (ok: any, no: any) => Promise.resolve().then(apply).then(ok, no),
        };
      },
    }),
  };
  const stepDef = {
    metadata: { id: 'custom.execute' },
    dagExecute: {
      requiredCapabilities: ['tool_use'],
      failurePolicy: 'record-and-continue',
      buildCoderPrompt: (i: Row) => i.issueKey,
    },
  };
  const enqueued: Row[] = [];
  const params = {
    taskId: 'task',
    userId: 'user',
    workspacePath: '/repo',
    providers: [],
    deps: {
      enqueueCliInvocation: async (p: Row) => {
        enqueued.push(p);
      },
    },
  };
  const ctx = {
    taskStepId: 'step',
    round: 0,
    epoch: 0,
    rerunGeneration: 0,
    throwIfCancelled() {},
    db,
    taskId: 'task',
    userId: 'user',
    repoPath: '/repo',
    sandboxWorkdir: '/repo',
    logger,
    emitProgress: async () => {},
  };
  return {
    db,
    plan,
    edges,
    planner,
    levels,
    rows,
    step,
    invocations,
    runs,
    events,
    checkpoints,
    operations,
    stepDef,
    enqueued,
    params,
    ctx,
    fault: (f?: typeof fault) => {
      fault = f;
    },
    run: (partial = true) =>
      resolveDagPhase(db, stepDef as never, step as never, ctx as never, params as never, partial),
    escalate: (snapshot = rows) =>
      resolveEscalationPhase({
        db,
        plan,
        issues: snapshot,
        level: levels[0],
        current: step,
        params,
        stepDef,
        providers: [],
        deps: params.deps,
        taskId: 'task',
        specView: { text: '', condensed: false },
        attachmentsNotice: '',
      } as never),
  };
}
beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  integrationFixture.path = '/repo/integration';
  vi.mocked(readSuppliedClaimDrops).mockReset().mockResolvedValue(new Map());
  vi.mocked(resolveTaskDispatch).mockReset().mockResolvedValue(dispatch());
  vi.mocked(gitRun)
    .mockReset()
    .mockImplementation(async (_cwd, args) => ({
      ...success,
      code: args.includes('diff-tree') ? 1 : 0,
      stdout: args.includes('rev-parse')
        ? 'a'.repeat(40)
        : args.includes('rev-list')
          ? `${'b'.repeat(40)} ${'c'.repeat(40)} ${'a'.repeat(40)}\n`
          : args.includes('show')
            ? `${String(args.at(-1)).split('--').at(-1)}: done`
            : '',
    }));
  vi.mocked(openMerge)
    .mockReset()
    .mockResolvedValue({ kind: 'merged' } as never);
  vi.mocked(abortOtherMerge).mockReset().mockResolvedValue({ ok: true });
  vi.mocked(abortMerge).mockReset().mockResolvedValue({ ok: true });
  vi.mocked(mergeOpenFor).mockReset().mockResolvedValue(true);
  vi.mocked(relocateFixerChanges).mockReset().mockResolvedValue(null);
  vi.mocked(completeMergeHostSide).mockReset().mockResolvedValue(false);
});

function deferred(h: ReturnType<typeof fixture>, key: string, holder = 'holder') {
  h.edges.push({
    waiterTaskId: 'task',
    planningGeneration: 'generation',
    unitKind: 'dag_issue',
    unitKey: key,
    state: 'unresolved',
    holderTaskId: holder,
  });
}
const pending = {
  outcome: 'pending',
  resolution: null,
  worktreePath: null,
  sandboxWorktreePath: null,
  branchName: null,
};
function forbidDeferredTrees() {
  const old = vi.mocked(gitRun).getMockImplementation()!;
  vi.mocked(gitRun).mockImplementation(async (...args) => {
    if (args[1].includes('worktree') && args[1].includes('add'))
      throw new Error('DEFERRED_WORKTREE');
    return old(...args);
  });
}
describe('partial DAG claim batches', () => {
  it('Connected: a completed unreviewed issue outside the batch cannot hold its review barrier', async () => {
    const h = fixture([issue('A', { ...pending, outcome: 'completed' }), issue('B')], true);
    deferred(h, 'A');
    forbidDeferredTrees();
    expect(await h.run()).toMatchObject({ result: { status: 'waiting_cli' } });
    expect(h.runs).toMatchObject([{ role: 'reviewer', dagIssueId: 'B' }]);
    Object.assign(h.invocations[0]!, {
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 0,
      supersededAt: null,
      consumedAt: null,
      parsedOutput: { verdict: 'approve', criteria_results: [], issues: [] },
    });
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    expect(h.rows[1]).toMatchObject({ resolution: 'approved', mergeStatus: 'clean' });
    expect(h.rows[0]!.resolution).toBeNull();
    expect(h.enqueued).toHaveLength(1);
  });
  it('D5 adopts a Retry whose held-row reset left reopened issues in the settled journal', async () => {
    const h = fixture([issue('A')]);
    h.plan.executionBatch = {
      version: 1,
      stepRowId: 'step',
      plannerStepId: 'planner',
      plannerGeneration: 0,
      planningGeneration: 'generation',
      levelId: null,
      issueIds: [],
      settledIssueIds: ['A'],
    };
    Object.assign(h.rows[0]!, { outcome: 'pending', mergeStatus: null });
    expect(await h.run()).toMatchObject({ result: { status: 'waiting_cli' } });
    expect(h.plan.executionBatch.issueIds).toEqual(['A']);
    expect(h.plan.executionBatch.settledIssueIds).toEqual([]);
    expect(h.enqueued).toHaveLength(1);
  });
  it('gives a dispatched coder the files a later task already changed', async () => {
    waiterChanges.list = [{ files: ['src/taken.ts'], truncated: false }];
    const h = fixture([issue('A', { outcome: 'pending' })]);
    h.stepDef.dagExecute.buildCoderPrompt = (i: Row) => `${i.issueKey}\n${i.claimChanges ?? ''}`;
    try {
      expect(await h.run()).toMatchObject({ result: { status: 'waiting_cli' } });
      expect(JSON.stringify(vi.mocked(resolveTaskDispatch).mock.calls)).toContain('src/taken.ts');
    } finally {
      waiterChanges.list = [];
    }
  });
  it('D3 keeps the per-level cancellation check in the level executor', async () => {
    const h = fixture([issue('A'), issue('B', { level: 1 })]);
    h.ctx.throwIfCancelled = () => {
      if (h.checkpoints.length) throw new Error('CANCELLED_BETWEEN_LEVELS');
    };
    await expect(h.run(false)).rejects.toThrow('CANCELLED_BETWEEN_LEVELS');
    expect(h.rows[0]!.mergeStatus).toBe('clean');
    expect(h.rows[1]!.mergeStatus).toBeNull();
  });
  it.each([
    { name: 'unknown key', rows: [issue('A', { dependsOn: ['UNKNOWN'] })] },
    { name: 'self dependency', rows: [issue('A', { dependsOn: ['A'] })] },
    {
      name: 'cycle',
      rows: [issue('A', { dependsOn: ['B'] }), issue('B', { level: 1, dependsOn: ['A'] })],
    },
    { name: 'same-level dependency', rows: [issue('A'), issue('B', { dependsOn: ['A'] })] },
    {
      name: 'later-level dependency',
      rows: [issue('A', { dependsOn: ['B'] }), issue('B', { level: 1 })],
    },
  ])('D2 still executes a plan with $name', async ({ rows }) => {
    const h = fixture(rows);
    const first = await selectClaimBatch(
      h.db,
      h.ctx as never,
      h.step as never,
      h.plan as never,
      h.levels as never,
    );
    expect(first).toMatchObject({
      kind: 'batch',
      batch: { issueIds: rows.filter((r) => r.level === 0).map((r) => r.id) },
    });
    expect(await h.run()).toMatchObject({ resolved: true });
    expect(h.rows.every((r) => r.mergeStatus === 'clean')).toBe(true);
  });
  it.each(['missing', 'unverified'])('D1 %s admission uses the level executor', async (state) => {
    const h = fixture([issue('A')]);
    deferred(h, 'A');
    if (state === 'missing') delete h.planner.output.claimAdmission;
    else h.planner.output.claimAdmission.state = 'unverified';
    h.ctx.logger = logger.child({});
    const warn = vi.spyOn(h.ctx.logger, 'warn').mockImplementation(() => {});
    const partial = (await repairSprintClaimBeforeImplementation(h.ctx as never)) === true;
    expect(partial).toBe(false);
    expect(await h.run(partial)).toMatchObject({ resolved: true });
    expect(h.plan.executionBatch).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'task', taskStepId: 'step' }),
      expect.any(String),
    );
  });
  it('D1 an unreadable batch journal fails the advance instead of switching executors', async () => {
    const h = fixture([issue('A')]);
    const query = h.db.query as unknown as Record<string, unknown>;
    h.ctx.db = {
      query: new Proxy(query, {
        get: (target, name: string) =>
          name === 'taskDagPlans'
            ? {
                findFirst: async () => {
                  throw new Error('CONNECTION_LOST');
                },
              }
            : target[name],
      }),
    } as never;
    await expect(repairSprintClaimBeforeImplementation(h.ctx as never)).rejects.toThrow(
      'CONNECTION_LOST',
    );
  });
  it.each(['missing', 'unverified', 'disabled'])(
    'D1 a persisted batch keeps partial mode with %s admission or switch',
    async (state) => {
      const h = fixture([issue('A', pending), issue('B')]);
      deferred(h, 'A');
      await selectClaimBatch(
        h.db,
        h.ctx as never,
        h.step as never,
        h.plan as never,
        h.levels as never,
      );
      if (state === 'missing') delete h.planner.output.claimAdmission;
      else if (state === 'unverified') h.planner.output.claimAdmission.state = 'unverified';
      else vi.mocked(configService.getBoolean).mockResolvedValue(false);
      const partial = (await repairSprintClaimBeforeImplementation(h.ctx as never)) === true;
      expect(partial).toBe(true);
      forbidDeferredTrees();
      expect(await h.run(partial)).toMatchObject({ result: { status: 'claim_blocked' } });
      expect(h.rows[0]).toMatchObject(pending);
      expect(h.rows[1]!.mergeStatus).toBe('clean');
    },
  );
  for (const review of [false, true])
    it(`runs free siblings and independent later work before parking; review=${review}`, async () => {
      const h = fixture(
        [
          issue('A', pending),
          issue('B', { resolution: review ? 'approved' : null }),
          issue('C', { level: 1, resolution: review ? 'approved' : null }),
          issue('D', { ...pending, level: 2, dependsOn: ['A'] }),
        ],
        review,
      );
      deferred(h, 'A');
      forbidDeferredTrees();
      const result = await h.run();
      expect(result).toMatchObject({
        resolved: false,
        result: { status: 'claim_blocked', units: [{ key: 'A' }] },
      });
      expect(h.rows.filter((r) => r.mergeStatus === 'clean').map((r) => r.issueKey)).toEqual([
        'B',
        'C',
      ]);
      expect(h.checkpoints).toEqual(['level-1']);
      expect(h.rows[0]).toMatchObject(pending);
      expect(h.rows[3]).toMatchObject(pending);
      expect(h.enqueued).toHaveLength(0);
      expect(h.plan.replannerInvocations).toBe(0);
      expect(h.plan.executionBatch).toBeTruthy();
    });
  it('refreshes actual files after a partial batch merges and the level stays open', async () => {
    const h = fixture([issue('A', pending), issue('B', { resolution: null })]);
    deferred(h, 'A');
    forbidDeferredTrees();
    vi.mocked(refreshClaimActualFiles).mockClear();
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    expect(h.rows[1]!.mergeStatus).toBe('clean');
    expect(h.checkpoints).toEqual([]);
    expect(refreshClaimActualFiles).toHaveBeenCalledTimes(1);
  });
  it.each(['proceeded', 'bypassed', 'released'])(
    '%s unblocks the issue without advice',
    async (state) => {
      const h = fixture([issue('A', pending)]);
      deferred(h, 'A');
      h.edges[0]!.state = state;
      const selection = await selectClaimBatch(
        h.db,
        h.ctx as never,
        h.step as never,
        h.plan as never,
        h.levels as never,
      );
      expect(selection).toMatchObject({ kind: 'batch', batch: { issueIds: ['A'] } });
      expect(h.enqueued).toHaveLength(0);
    },
  );
  it('retains a wait until all holders are resolved and resumes after the last', async () => {
    const h = fixture([issue('A', pending)]);
    deferred(h, 'A', 'one');
    deferred(h, 'A', 'two');
    forbidDeferredTrees();
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    h.edges[0]!.state = 'proceeded';
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    h.edges[1]!.state = 'released';
    Object.assign(h.rows[0]!, {
      worktreePath: '/repo/A',
      branchName: 'feature--A',
      outcome: 'completed',
    });
    expect(await h.run()).toMatchObject({ resolved: true });
    expect(h.checkpoints).toEqual(['level-0']);
  });
  it('R6 claim settlement retains the level first-dispatch stamp', async () => {
    const h = fixture([issue('A')]);
    h.levels[0].mergeState = { coderDispatched: true, activeConflict: 'A' };
    expect(await h.run()).toMatchObject({ resolved: true });
    expect(h.levels[0].mergeState).toEqual({ coderDispatched: true });
  });
  it('off does not access the batch journal and keeps the level executor', async () => {
    const h = fixture([issue('A')]);
    deferred(h, 'A');
    Object.defineProperty(h.plan, 'executionBatch', {
      get() {
        throw new Error('OFF_BATCH_READ');
      },
      set() {
        throw new Error('OFF_BATCH_WRITE');
      },
    });
    expect(await h.run(false)).toMatchObject({ resolved: true });
    expect(h.checkpoints).toEqual(['level-0']);
  });
  for (const boundary of ['batch', 'merge', 'checkpoint'])
    it(`restarts at ${boundary} without completing a deferred logical level`, async () => {
      const h = fixture([
        issue('A', pending),
        issue('B', { outcome: 'pending' }),
        issue('C', { level: 1, outcome: 'pending' }),
      ]);
      deferred(h, 'A');
      forbidDeferredTrees();
      const drive = async () => {
        for (let pass = 0; pass < 8; pass++) {
          const result = await h.run();
          if (result.resolved || result.result.status !== 'waiting_cli') return result;
          for (const invocation of h.invocations.filter((inv) => !inv.endedAt)) {
            const member = h.rows.find((row) => row.cliInvocationId === invocation.id)!;
            Object.assign(invocation, {
              startedAt: new Date(),
              endedAt: new Date(),
              exitCode: 0,
              supersededAt: null,
              consumedAt: null,
              parsedOutput: {
                issue_id: member.issueKey,
                outcome: 'completed',
                files_modified: [member.issueKey + '.ts'],
                debt_items: [],
                concerns: '',
              },
            });
          }
        }
        throw new Error('DAG did not reach a barrier');
      };
      let crashed = false;
      h.fault((table, patch) => {
        if (
          !crashed &&
          ((boundary === 'batch' && table === schema.taskDagPlans && patch.executionBatch) ||
            (boundary === 'merge' && table === schema.taskDagIssues && patch.mergeStatus) ||
            (boundary === 'checkpoint' && table === schema.taskDagLevels && patch.checkpointedAt))
        ) {
          crashed = true;
          throw new Error('WORKER_DEATH');
        }
      });
      await expect(drive()).rejects.toThrow('WORKER_DEATH');
      h.fault();
      expect(await drive()).toMatchObject({ result: { status: 'claim_blocked' } });
      expect(h.levels[0]!.checkpointedAt).toBeNull();
      expect(h.rows[1]!.mergeStatus).toBe('clean');
      expect(h.rows[2]!.mergeStatus).toBe('clean');
      expect(
        h.enqueued.map(
          (payload) => h.rows.find((row) => row.cliInvocationId === payload.invocationId)!.issueKey,
        ),
      ).toEqual(['B', 'C']);
      // Dying inside the merge status write loses it, so the next pass asks git about B again.
      expect(vi.mocked(openMerge).mock.calls.map((call) => call[1])).toEqual(
        boundary === 'merge'
          ? ['refs/heads/feature--B', 'refs/heads/feature--B', 'refs/heads/feature--C']
          : ['refs/heads/feature--B', 'refs/heads/feature--C'],
      );
    });
  it('dispatches and ingests only free coders before the claim handoff', async () => {
    const h = fixture([issue('A', pending), issue('B', { outcome: 'pending', resolution: null })]);
    deferred(h, 'A');
    forbidDeferredTrees();
    expect(await h.run()).toMatchObject({ result: { status: 'waiting_cli' } });
    expect(h.enqueued).toHaveLength(1);
    expect(h.rows[0]!.cliInvocationId).toBeNull();
    expect(h.plan.executionBatch.issueIds).toEqual(['B']);
    Object.assign(h.invocations[0]!, {
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 0,
      supersededAt: null,
      consumedAt: null,
      parsedOutput: {
        issue_id: 'B',
        outcome: 'completed',
        files_modified: ['b.ts'],
        debt_items: [],
        concerns: '',
      },
    });
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    expect(h.rows[1]!.mergeStatus).toBe('clean');
    expect(h.enqueued).toHaveLength(1);
  });
  it('keeps failure-policy accounting separate from a pending claim', async () => {
    const h = fixture([
      issue('A', pending),
      issue('B', { outcome: 'failed_unrecoverable', resolution: null }),
      issue('C', { level: 1 }),
    ]);
    deferred(h, 'A');
    forbidDeferredTrees();
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    expect(h.rows[0]).toMatchObject({ ...pending, infraRetries: 0, advisorInvocations: 0 });
    expect(h.rows[1]!.resolution).toBe('failed_unrecoverable');
    expect(h.rows[2]!.mergeStatus).toBe('clean');
  });
  it('does not classify a claim-deferred issue as a failed prerequisite outcome', async () => {
    const h = fixture([
      issue('FAILED', { outcome: 'failed_unrecoverable', resolution: null }),
      issue('WAIT', { ...pending, level: 1, dependsOn: ['FAILED'] }),
      issue('FREE', { level: 1 }),
    ]);
    deferred(h, 'WAIT');
    forbidDeferredTrees();
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    expect(h.rows[1]).toMatchObject({ ...pending, infraRetries: 0, advisorInvocations: 0 });
    expect(h.rows[2]!.mergeStatus).toBe('clean');
  });
  it('resumes a free reviewer barrier without dispatching a deferred sibling', async () => {
    const h = fixture([issue('A', pending), issue('B')], true);
    deferred(h, 'A');
    forbidDeferredTrees();
    expect(await h.run()).toMatchObject({ result: { status: 'waiting_cli' } });
    expect(h.enqueued).toHaveLength(1);
    expect(h.runs).toMatchObject([{ role: 'reviewer', dagIssueId: 'B' }]);
    Object.assign(h.invocations[0]!, {
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 0,
      supersededAt: null,
      consumedAt: null,
      parsedOutput: { verdict: 'approve', criteria_results: [], issues: [] },
    });
    expect(await h.run()).toMatchObject({ result: { status: 'claim_blocked' } });
    expect(h.rows[1]).toMatchObject({ resolution: 'approved', mergeStatus: 'clean' });
    expect(h.rows[0]).toMatchObject({
      ...pending,
      infraRetries: 0,
      reviewInfraRetries: 0,
      advisorInvocations: 0,
    });
    expect(h.enqueued).toHaveLength(1);
  });
  it('adopts a batch checkpoint completed by the off executor before re-enable', async () => {
    const h = fixture([
      issue('A', pending),
      issue('C', { level: 1, outcome: 'pending' }),
      issue('D', { level: 2 }),
    ]);
    deferred(h, 'A');
    forbidDeferredTrees();
    expect(await h.run()).toMatchObject({ result: { status: 'waiting_cli' } });
    expect(h.plan.executionBatch.issueIds).toEqual(['C']);
    h.levels[0]!.checkpointedAt = new Date();
    h.levels[1]!.checkpointedAt = new Date();
    Object.assign(h.rows[0]!, { outcome: 'completed', mergeStatus: 'clean' });
    Object.assign(h.rows[1]!, { outcome: 'completed', mergeStatus: 'clean' });
    expect(await h.run()).toMatchObject({ resolved: true });
    expect(h.enqueued).toHaveLength(1);
    expect(h.levels[2]!.checkpointedAt).not.toBeNull();
  });

  it('settles an invocation admitted by the off path before enabling claim parks', async () => {
    const h = fixture([issue('A', { outcome: 'running', cliInvocationId: 'existing' })]);
    deferred(h, 'A');
    h.invocations.push({
      id: 'existing',
      taskStepId: 'step',
      startedAt: new Date(),
      endedAt: new Date(),
      supersededAt: null,
      consumedAt: null,
      exitCode: 0,
      parsedOutput: {
        issue_id: 'A',
        outcome: 'completed',
        files_modified: ['a.ts'],
        debt_items: [],
        concerns: '',
      },
    });
    expect(await h.run()).toMatchObject({ resolved: true });
    expect(h.enqueued).toHaveLength(0);
    expect(h.rows[0]!.mergeStatus).toBe('clean');
  });
});
