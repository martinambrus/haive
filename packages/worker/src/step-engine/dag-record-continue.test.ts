vi.mock('./steps/workflow/_fix-attempts.js', async (original) => ({
  ...(await original<typeof import('./steps/workflow/_fix-attempts.js')>()),
  loadAttempts: async () => [],
  recordAttempt: async () => {},
  observeAttempts: async (db: unknown, _id: string, fn: (tx: unknown) => unknown) => fn(db),
  finalizeAttempts: async () => {},
  withAttemptOwner: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
import { resetStepAndDownstream } from '../queues/_step-reset.js';
import { advanceStep } from './step-runner.js';
import { cp, rename, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, resetDagCurrentLevelForRetry } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { logger } from '@haive/shared';
import * as fsSafe from '@haive/shared/fs-safe';
import { addWorktreeSubmodule } from '../../test/support/submodule-worktree.js';
import {
  resolveDagPhase,
  resolveEscalationPhase,
  resolveReviewPhase,
  replannerPrompt,
  parseCoderResult,
  ingestReviewRun,
  ingestAdvisor,
} from './dag-executor.js';
import {
  CLI_RUNNER_WAIT_HEADLINE,
  OUTPUT_TRUNCATION_HEADLINE,
  PROVIDER_FATAL_HEADLINES,
} from '../queues/cli-exec/failure-class.js';
import { StepSupersededError } from './step-ownership.js';
import { resolveTaskDispatch } from '../orchestrator/dispatcher.js';
import * as carry from '../repo/carry-untracked.js';
import { gitRun } from '../repo/git-exec.js';
import { recordLedgerEntry } from './task-ledger.js';
import * as implementationChanges from './steps/workflow/_impl-changes.js';
import { readSuppliedClaimDrops } from './claim-drop-evidence.js';
import {
  openMerge,
  abortOtherMerge,
  abortMerge,
  mergeOpenFor,
  relocateFixerChanges,
  completeMergeHostSide,
} from './git-merge.js';
import {
  issueNoChange,
  issueBlocked,
  DAG_NO_CHANGE_MARKER,
  DAG_FINAL_FAILURE_MARKER,
  DAG_BLOCKED_BY_MARKER,
  loadDagOutcomeCounts,
} from './dag-outcomes.js';

// Claim Git/SQL and cancellation have dedicated controls; these contexts model DAG outcomes.
vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  requestTaskClaimRelease: vi.fn(),
}));
vi.mock('./task-claims.js', () => ({ refreshClaimActualFiles: vi.fn() }));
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
  const step: Row = { id: 'step', status: 'running', round: 0 };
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
    [schema.taskSteps, [step]],
  ]);
  let fault: ((table: unknown, patch: Row) => void) | undefined;
  const checkpoints: string[] = [];
  const operations: { kind: 'lock' | 'write'; table: unknown }[] = [];
  const history = vi.fn(async (opts?: any) =>
    events.filter((event) => !opts?.where || matches(opts.where, event)),
  );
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
          // The executor fixture has one task, so no other task or issue holds a path.
          findMany: name === 'taskEvents' ? history : async () => [],
          findFirst: async (opts: any) => {
            if (name === 'taskDagPlans') return plan;
            if (name === 'cliInvocations') return invocations.find((i) => matches(opts.where, i));
            if (name === 'taskSteps') return step;
            return undefined;
          },
        }),
      },
    ),
    select: (cols: Row | undefined) => ({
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
                  if (table === schema.taskSteps && !cols?.id)
                    return {
                      ...r,
                      output: {
                        worktreePath: integrationFixture.path,
                        branchName: 'feature',
                        sandboxWorktreePath: integrationFixture.path,
                      },
                    };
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
            fault?.(table, patch);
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
          fault?.(table, v);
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
    levels,
    rows,
    step,
    invocations,
    runs,
    events,
    history,
    checkpoints,
    operations,
    stepDef,
    enqueued,
    params,
    ctx,
    fault: (f?: typeof fault) => {
      fault = f;
    },
    run: () => resolveDagPhase(db, stepDef as never, step as never, ctx as never, params as never),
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

const failure = { outcome: 'failed_unrecoverable', resolution: 'failed_unrecoverable' };
describe('claim-drop dependency admission', () => {
  for (const policy of ['default', 'record-and-continue'] as const) {
    for (const review of [false, true])
      it.each([
        'undelivered',
        'supplied-without-receipt',
        'supplied-merged',
        ...(review ? ['replanner'] : []),
      ])(`${policy}, review=${review}: %s before dependent worktrees or coders`, async (kind) => {
        const h = fixture(
          [
            issue('A', {
              outcome: kind === 'replanner' ? 'failed_unrecoverable' : 'completed',
              resolution:
                kind === 'undelivered'
                  ? 'claim_undelivered'
                  : kind === 'replanner'
                    ? 'skipped'
                    : 'supplied_by_holder',
            }),
            issue('B', {
              level: 1,
              outcome: 'pending',
              worktreePath: null,
              branchName: null,
              dependsOn: ['A'],
            }),
            issue('C', {
              level: 2,
              outcome: 'pending',
              worktreePath: null,
              branchName: null,
              dependsOn: ['B'],
            }),
          ],
          review,
        );
        if (policy === 'default') Reflect.deleteProperty(h.stepDef.dagExecute, 'failurePolicy');
        if (kind === 'supplied-merged')
          vi.mocked(readSuppliedClaimDrops).mockResolvedValue(new Map([['A', {} as never]]));
        const blocked =
          kind === 'undelivered' ||
          kind === 'supplied-without-receipt' ||
          (kind === 'replanner' && policy === 'record-and-continue');
        const runGit = vi.mocked(gitRun).getMockImplementation()!;
        vi.mocked(gitRun).mockImplementation(async (...args) => {
          if (args[1].includes('worktree') && args[1].includes('add'))
            throw new Error('DEPENDENT_WORKTREE');
          return runGit(...args);
        });
        let result;
        if (blocked) result = await h.run();
        else {
          h.ctx.repoPath = await mkdtemp(path.join(tmpdir(), 'dag-dependent-'));
          try {
            await expect(h.run()).rejects.toThrow('DEPENDENT_WORKTREE');
          } finally {
            await rm(h.ctx.repoPath, { recursive: true, force: true });
            h.ctx.repoPath = '/repo';
          }
          h.rows[1]!.worktreePath = '/repo/B';
          h.rows[1]!.branchName = 'feature--B';
          result = await h.run();
        }
        expect(issueBlocked(h.rows[1] as never)).toBe(blocked);
        if (blocked) {
          expect(h.rows[1]).toMatchObject({
            outcome: 'failed_unrecoverable',
            resolution: 'failed_unrecoverable',
            worktreePath: null,
            cliInvocationId: null,
          });
          expect(h.enqueued).toEqual([]);
          expect(gitRun).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.arrayContaining(['worktree', 'add']),
          );
          if (policy === 'default' && !review)
            expect(result).toMatchObject({ resolved: false, result: { status: 'failed' } });
          else {
            expect(result.resolved).toBe(true);
            expect(issueBlocked(h.rows[2] as never)).toBe(true);
          }
        } else {
          expect(result).toMatchObject({ resolved: false, result: { status: 'waiting_cli' } });
          expect(h.enqueued).toHaveLength(1);
          expect(h.rows[1]!.worktreePath).not.toBeNull();
        }
      });
  }
});

describe('issue-result aborts', () => {
  for (const review of [false, true])
    for (const policy of ['fail-step', 'record-and-continue'] as const) {
      for (const kind of ['coder', 'refusal', 'replanner-abort', 'replan-exhausted'] as const) {
        if (!review && !['coder', 'refusal'].includes(kind)) continue;
        it(`${kind}, review=${review}, policy=${policy}`, async () => {
          const h = fixture(
            [
              issue('A', {
                ...failure,
                ...(kind === 'refusal'
                  ? { errorMessage: `${PROVIDER_FATAL_HEADLINES.content_filter}: denied` }
                  : {}),
                advisorInvocations: 3,
                lastAdvisorAction: 'ESCALATE_TO_REPLAN',
              }),
              issue('D', { resolution: review ? 'approved' : null }),
            ],
            review,
          );
          h.stepDef.dagExecute.failurePolicy = policy;
          if (kind === 'replanner-abort') {
            h.plan.replannerInvocationId = 'replan';
            h.invocations.push({
              id: 'replan',
              endedAt: new Date(),
              startedAt: new Date(),
              exitCode: 0,
              parsedOutput: {
                action: 'ABORT',
                reasoning: 'declined',
                skip_downstream: [],
                new_levels: [],
              },
            });
          } else h.plan.replannerInvocations = 3;
          const r = await h.run();
          expect(r.resolved).toBe(policy === 'record-and-continue');
          expect(openMerge).toHaveBeenCalledTimes(policy === 'record-and-continue' ? 1 : 0);
          if (policy === 'record-and-continue') {
            expect(h.rows[0]?.resolution).toBe('failed_unrecoverable');
            expect(h.rows[1]?.mergeStatus).toBe('clean');
            expect(h.checkpoints).toEqual(['level-0']);
          }
        });
      }
    }
});

it('blocks A -> B -> C before any worktree or dispatch while independent D merges', async () => {
  const h = fixture([
    issue('A', failure),
    issue('B', {
      level: 1,
      outcome: 'pending',
      worktreePath: null,
      branchName: null,
      dependsOn: ['A'],
    }),
    issue('C', {
      level: 2,
      outcome: 'pending',
      worktreePath: null,
      branchName: null,
      dependsOn: ['B'],
    }),
    issue('D'),
  ]);
  expect((await h.run()).resolved).toBe(true);
  expect(h.rows.filter((i) => issueBlocked(i as never)).map((i) => i.issueKey)).toEqual(['B', 'C']);
  expect(h.enqueued).toEqual([]);
  expect(gitRun).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining(['worktree', 'add']),
  );
  expect(vi.mocked(openMerge).mock.calls.map((c) => c[1])).toEqual(['refs/heads/feature--D']);
});

it('keeps an empty branch unmerged, blocks its dependent and checkpoints once on re-entry', async () => {
  vi.mocked(gitRun).mockImplementation(async (_cwd, args) => ({
    ...success,
    stdout: args.includes('show') ? 'A: done' : '',
  }));
  const h = fixture([
    issue('A'),
    issue('B', {
      level: 1,
      outcome: 'pending',
      worktreePath: null,
      branchName: null,
      dependsOn: ['A'],
    }),
  ]);
  expect((await h.run()).resolved).toBe(true);
  expect(issueNoChange(h.rows[0] as never)).toBe(true);
  expect(h.rows[0]).toMatchObject({ mergeStatus: null, mergedAt: null });
  expect(openMerge).not.toHaveBeenCalled();
  expect((await h.run()).resolved).toBe(true);
  expect(h.checkpoints).toEqual(['level-0', 'level-1']);
  expect(await loadDagOutcomeCounts(h.db, 'task')).toMatchObject({
    noChange: 1,
    blocked: 1,
    merged: 0,
    total: 2,
  });
});

it('excludes refused/blocked text and ids from a healthy failure replanner context', async () => {
  const secret = 'REFUSED_PAYLOAD';
  const h = fixture(
    [
      issue(secret, {
        ...failure,
        title: secret,
        concerns: secret,
        errorMessage: `${PROVIDER_FATAL_HEADLINES.content_filter}: ${secret}`,
      }),
      issue('BLOCKED_PAYLOAD', {
        ...failure,
        cliInvocationId: null,
        concerns: `${DAG_BLOCKED_BY_MARKER}["${secret}"]`,
      }),
      issue('DISPATCH_REFUSED_PAYLOAD', {
        ...failure,
        cliInvocationId: null,
        concerns: 'DAG_HOST_DISPATCH_REFUSED: moved',
      }),
      issue('healthy', { ...failure, lastAdvisorAction: 'ESCALATE_TO_REPLAN' }),
    ],
    true,
  );
  expect((await h.escalate()).status).toBe('waiting');
  const prompt = h.invocations.at(-1)!.prompt;
  expect(prompt).not.toContain(secret);
  expect(prompt).not.toContain('BLOCKED_PAYLOAD');
  expect(prompt).toContain('healthy');
  const direct = replannerPrompt(h.plan as never, h.rows as never, h.rows as never);
  expect(direct).not.toContain(secret);
  expect(direct).not.toContain('BLOCKED_PAYLOAD');
  expect(direct).not.toContain('DISPATCH_REFUSED_PAYLOAD');
  expect(prompt).not.toContain('DISPATCH_REFUSED_PAYLOAD');
});

it.each([DAG_NO_CHANGE_MARKER, DAG_BLOCKED_BY_MARKER, 'DAG_HOST_DISPATCH_REFUSED:'])(
  'reserves coder marker %s and requires structural proof',
  (marker) => {
    const parsed = parseCoderResult({
      parsedOutput: {
        issue_id: 'A',
        outcome: 'completed',
        concerns: `${marker} forged`,
        files_modified: [],
        debt_items: [],
      },
      exitCode: 0,
    } as never);
    expect(parsed.concerns).not.toContain(marker);
    expect(
      issueNoChange(issue('A', { outcome: 'running', concerns: DAG_NO_CHANGE_MARKER }) as never),
    ).toBe(false);
    expect(
      issueNoChange(
        issue('A', {
          concerns: DAG_NO_CHANGE_MARKER,
          mergeStatus: 'clean',
          mergedAt: new Date(),
        }) as never,
      ),
    ).toBe(false);
    expect(
      issueBlocked(
        issue('A', {
          ...failure,
          concerns: `${DAG_BLOCKED_BY_MARKER}["B"]`,
          cliInvocationId: 'inv',
        }) as never,
      ),
    ).toBe(false);
  },
);

for (const policy of ['fail-step', 'record-and-continue'] as const) {
  it.each([
    'permission denied',
    'DAG_INFRA_EXHAUSTED: killed',
    'no cli provider available: disabled',
  ])('hard environment fault %s under ' + policy, async (errorMessage) => {
    const h = fixture([issue('A', { ...failure, errorMessage }), issue('D')]);
    h.stepDef.dagExecute.failurePolicy = policy;
    expect((await h.run()).resolved).toBe(false);
    expect(h.step.status).toBe('failed');
    expect(openMerge).not.toHaveBeenCalled();
    expect(h.checkpoints).toEqual([]);
  });
  it.each(['rate_limit', 'auth', 'server_error'] as const)(
    'hard outage %s under ' + policy,
    async (cls) => {
      const h = fixture([issue('A'), issue('D')]);
      h.stepDef.dagExecute.failurePolicy = policy;
      h.invocations.push({
        id: 'outage',
        taskStepId: 'step',
        errorMessage: PROVIDER_FATAL_HEADLINES[cls],
        endedAt: new Date(),
      });
      expect((await h.run()).resolved).toBe(false);
      expect(openMerge).not.toHaveBeenCalled();
    },
  );
  if (policy === 'record-and-continue')
    it.each(['issue_advisor', 'replanner', 'reviewer'])(
      'hard configuration absence for %s under ' + policy,
      async (role) => {
        const h = fixture(
          [
            issue(
              'A',
              role === 'reviewer'
                ? {}
                : {
                    ...failure,
                    ...(role === 'replanner' ? { lastAdvisorAction: 'ESCALATE_TO_REPLAN' } : {}),
                  },
            ),
          ],
          true,
        );
        h.stepDef.dagExecute.failurePolicy = policy;
        vi.mocked(resolveTaskDispatch).mockResolvedValue({
          mode: 'skip',
          reason: 'disabled',
        } as never);
        await expect(h.run()).rejects.toThrow(/no cli provider available/i);
        expect(h.checkpoints).toEqual([]);
      },
    );
  it('hard merge refusal under ' + policy, async () => {
    const h = fixture([issue('D')]);
    h.stepDef.dagExecute.failurePolicy = policy;
    vi.mocked(openMerge).mockResolvedValue({ kind: 'refused', detail: 'dirty checkout' } as never);
    expect((await h.run()).resolved).toBe(false);
    expect(h.checkpoints).toEqual([]);
  });
}

it.each(['before outcome', 'after merge', 'before checkpoint'])(
  'resumes a crash %s without coder redispatch or duplicate landed merge',
  async (point) => {
    const h = fixture([issue('A', failure), issue('D')]);
    let once = true;
    h.fault((table, patch) => {
      if (!once) return;
      if (
        (point === 'before outcome' &&
          table === schema.taskDagIssues &&
          patch.resolution === 'failed_unrecoverable') ||
        (point === 'after merge' &&
          table === schema.taskDagIssues &&
          patch.mergeStatus === 'clean') ||
        (point === 'before checkpoint' && table === schema.taskDagLevels && patch.checkpointedAt)
      ) {
        once = false;
        throw new Error('crash');
      }
    });
    const landed = new Set<string>();
    let commits = 0;
    vi.mocked(openMerge).mockImplementation(async (_dir, ref) => {
      if (!landed.has(ref)) {
        landed.add(ref);
        commits++;
      }
      return { kind: 'merged' } as never;
    });
    await expect(h.run()).rejects.toThrow('crash');
    h.fault();
    expect((await h.run()).resolved).toBe(true);
    expect(h.enqueued).toEqual([]);
    expect(commits).toBe(1);
    expect(h.checkpoints).toEqual(['level-0']);
  },
);

it('ownership loss cannot be recorded as a partial success', async () => {
  const h = fixture([issue('A', failure)]);
  h.step.status = 'pending';
  await expect(h.run()).rejects.toBeInstanceOf(StepSupersededError);
  expect(h.checkpoints).toEqual([]);
});

it('does not block a dependent while its prerequisite can still be advised', async () => {
  const h = fixture(
    [
      issue('A', failure),
      issue('B', {
        level: 1,
        outcome: 'pending',
        worktreePath: null,
        branchName: null,
        dependsOn: ['A'],
      }),
    ],
    true,
  );
  expect((await h.run()).resolved).toBe(false);
  expect(h.rows[1]?.outcome).toBe('pending');
  expect(h.enqueued).toHaveLength(1);
});

it.each([false, true])(
  'replays a durable no-change result before checkpoint without committing or merging it (review=%s)',
  async (review) => {
    const normalGit = vi.mocked(gitRun).getMockImplementation()!;
    vi.mocked(gitRun).mockImplementation(async (dir, args, opts) =>
      args.includes('show') && args.at(-1) === 'refs/heads/feature--A'
        ? success
        : normalGit(dir, args, opts),
    );
    const h = fixture(
      [
        issue('A', { resolution: review ? 'approved' : null }),
        issue('D', { resolution: review ? 'approved' : null }),
      ],
      review,
    );
    h.fault((table, patch) => {
      if (table === schema.taskDagLevels && patch.checkpointedAt)
        throw new Error('before checkpoint');
    });
    await expect(h.run()).rejects.toThrow('before checkpoint');
    expect(issueNoChange(h.rows[0] as never)).toBe(true);
    expect(h.rows[0]?.mergeStatus).toBeNull();
    const calls = vi.mocked(gitRun).mock.calls.length;
    h.fault();
    expect((await h.run()).resolved).toBe(true);
    expect(
      vi
        .mocked(gitRun)
        .mock.calls.slice(calls)
        .filter(([dir, args]) => dir === '/repo/A' && !args.includes('remove')),
    ).toEqual([]);
    expect(vi.mocked(openMerge).mock.calls.map((c) => c[1])).toEqual(['refs/heads/feature--D']);
    expect(h.checkpoints).toEqual(['level-0']);
  },
);

for (const policy of ['fail-step', 'record-and-continue'] as const) {
  if (policy === 'record-and-continue')
    it.each(['advisor', 'replanner'])(
      'keeps %s environment faults hard under ' + policy,
      async (role) => {
        const h = fixture([issue('A', failure)], true);
        h.stepDef.dagExecute.failurePolicy = policy;
        const inv = {
          id: 'agent',
          taskStepId: 'step',
          startedAt: new Date(),
          endedAt: new Date(),
          exitCode: 1,
          errorMessage: 'permission denied',
          parsedOutput: { action: 'ABORT' },
        };
        h.invocations.push(inv);
        if (role === 'replanner') h.plan.replannerInvocationId = inv.id;
        else
          h.runs.push({
            id: 'advice',
            dagIssueId: 'A',
            role: 'issue_advisor',
            consumedAt: null,
            cliInvocationId: inv.id,
          });
        await expect(h.run()).rejects.toThrow(/permission denied/);
        expect(h.checkpoints).toEqual([]);
        expect(h.rows[0]?.concerns).toBe('');
      },
    );
  it('keeps a refused merge fixer hard under ' + policy, async () => {
    const h = fixture([issue('D', { mergeStatus: 'conflict' })]);
    h.stepDef.dagExecute.failurePolicy = policy;
    h.levels[0].mergeState = { activeConflict: 'D', fixInvocationId: 'fixer', conflictRetries: {} };
    h.invocations.push({
      id: 'fixer',
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 1,
      errorMessage: PROVIDER_FATAL_HEADLINES.content_filter,
    });
    expect((await h.run()).resolved).toBe(false);
    expect(h.checkpoints).toEqual([]);
    expect(h.enqueued).toEqual([]);
    expect(abortMerge).toHaveBeenCalled();
  });
  it('keeps a refused merge abort hard under ' + policy, async () => {
    const h = fixture([issue('D')]);
    h.stepDef.dagExecute.failurePolicy = policy;
    vi.mocked(abortOtherMerge).mockResolvedValue({
      ok: false,
      blocking: ['a'],
      detail: 'abort refused',
    });
    expect((await h.run()).resolved).toBe(false);
    expect(h.checkpoints).toEqual([]);
    expect(h.events.some((e) => e.eventType === 'merge.abort_failed')).toBe(true);
  });
  it('does not turn ownership loss into completion under ' + policy, async () => {
    const h = fixture([issue('A', failure)]);
    h.stepDef.dagExecute.failurePolicy = policy;
    h.step.status = 'pending';
    await expect(h.run()).rejects.toBeInstanceOf(StepSupersededError);
    expect(h.checkpoints).toEqual([]);
  });
}

it('atomically retains a replanner ABORT across an interrupted outcome publication', async () => {
  const h = fixture([issue('A', failure), issue('D', { resolution: 'approved' })], true);
  h.plan.replannerInvocationId = 'replan';
  h.invocations.push({
    id: 'replan',
    startedAt: new Date(),
    endedAt: new Date(),
    exitCode: 0,
    parsedOutput: {
      action: 'ABORT',
      reasoning: 'legitimate decline',
      skip_downstream: [],
      new_levels: [],
    },
  });
  h.fault((table, patch) => {
    if (table === schema.taskDagPlans && patch.lastReplannerAction === 'ABORT')
      throw new Error('outcome crash');
  });
  await expect(h.run()).rejects.toThrow('outcome crash');
  expect(h.plan.replannerInvocationId).toBe('replan');
  expect(h.plan.replannerInvocations).toBe(0);
  expect(h.rows[0]?.concerns).toBe('');
  h.fault();
  expect((await h.run()).resolved).toBe(true);
  expect(h.plan.replannerInvocations).toBe(1);
  expect(h.enqueued).toEqual([]);
});

it('the default hook still fails on an empty branch and never checkpoints it', async () => {
  const h = fixture([issue('A')]);
  delete (h.stepDef.dagExecute as { failurePolicy?: string }).failurePolicy;
  vi.mocked(gitRun).mockResolvedValue(success);
  expect((await h.run()).resolved).toBe(false);
  expect(h.step.errorMessage).toContain('no branch changes');
  expect(h.checkpoints).toEqual([]);
  expect(openMerge).not.toHaveBeenCalled();
});

it('keeps an unregistered non-empty issue directory and explains how to Retry', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dag-issue-'));
  try {
    const dir = path.join(root, '.haive/worktrees/feature--A');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'notes'), 'keep');
    const h = fixture([issue('A', { outcome: 'pending', worktreePath: null, branchName: null })]);
    h.ctx.repoPath = root;
    await expect(h.run()).rejects.toThrow(
      /\.haive\/worktrees\/feature--A.*check.*remove.*move.*Retry/is,
    );
    expect(await readFile(path.join(dir, 'notes'), 'utf8')).toBe('keep');
    expect(
      vi
        .mocked(gitRun)
        .mock.calls.some(([, args]) => args.includes('worktree') && args.includes('remove')),
    ).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe('DAG branches shadowed by tags', () => {
  let template: string;
  let root: string;
  let issueTip: string;
  let integrationTip: string;
  async function git(...args: string[]) {
    const r = await gitRun(root, args);
    if (r.code !== 0) throw new Error(`Fixture git ${args[0]} failed (exit ${r.code})`);
    return r.stdout.trim();
  }
  async function useRealGit() {
    const real = await vi.importActual<typeof import('../repo/git-exec.js')>('../repo/git-exec.js');
    vi.mocked(gitRun).mockImplementation(real.gitRun);
  }
  beforeAll(async () => {
    await useRealGit();
    template = root = await mkdtemp(path.join(tmpdir(), 'dag-tag-template-'));
    await git('init', '-b', 'feature');
    await git('config', 'maintenance.auto', 'false');
    await git('config', 'user.name', 'Fixture');
    await git('config', 'user.email', 'fixture@example.test');
    await git('commit', '--allow-empty', '-m', 'base');
    await git('tag', 'feature');
    // The tag even has a valid two-parent receipt. Only the newer branch tip is unmerged.
    await git('switch', '-c', 'earlier');
    await writeFile(path.join(root, 'earlier'), 'old');
    await git('add', 'earlier');
    await git('commit', '-m', 'D: earlier');
    await git('switch', 'feature');
    await git('merge', '--no-ff', '--no-edit', 'earlier');
    integrationTip = await git('rev-parse', 'HEAD');
    await git('switch', '-c', 'feature--D');
    await writeFile(path.join(root, 'delivered'), 'new');
    await git('add', 'delivered');
    await git('commit', '-m', 'D: implementation');
    issueTip = await git('rev-parse', 'HEAD');
    await git('switch', 'feature');
    await git('tag', 'feature--D', 'refs/heads/earlier');
  });
  afterAll(async () => {
    await rm(template, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await useRealGit();
    const real = await vi.importActual<typeof import('./git-merge.js')>('./git-merge.js');
    vi.mocked(openMerge).mockImplementation(real.openMerge);
    vi.mocked(completeMergeHostSide).mockImplementation(real.completeMergeHostSide);
    root = await mkdtemp(path.join(tmpdir(), 'dag-tag-'));
    await cp(template, root, { recursive: true });
    integrationFixture.path = root;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('keeps an unmerged issue in conflict when a fixer returns with no merge open', async () => {
    const h = fixture([issue('D', { mergeStatus: 'conflict' })]);
    h.ctx.repoPath = root;
    h.levels[0].mergeState = { activeConflict: 'D', fixInvocationId: 'fixer', conflictRetries: {} };
    h.invocations.push({ id: 'fixer', startedAt: new Date(), endedAt: new Date(), exitCode: 0 });
    const result = await h.run();
    expect(await git('rev-parse', 'HEAD')).toBe(integrationTip);
    expect.soft(h.rows[0]).toMatchObject({ mergeStatus: 'conflict', mergedAt: null });
    expect.soft(h.checkpoints).toEqual([]);
    expect(result.resolved).toBe(false);
  });

  it.each([false, true])(
    'merges the issue tip and records its own receipt (retry=%s)',
    async (retry) => {
      const dir = path.join(root, 'D');
      await git('worktree', 'add', dir, 'feature--D');
      const h = fixture([
        issue('D', { worktreePath: dir, mergeStatus: retry ? 'conflict' : null }),
      ]);
      h.ctx.repoPath = root;
      if (retry) h.step.aiFixContext = { reason: 'retry' };
      expect((await h.run()).resolved).toBe(true);
      const head = await git('rev-parse', 'HEAD');
      expect(head).not.toBe(integrationTip);
      expect(await git('rev-parse', 'HEAD^2')).toBe(issueTip);
      expect(await git('log', '-1', '--format=%s')).toBe("Merge branch 'feature--D' into feature");
      expect(h.rows[0]).toMatchObject({ mergeStatus: 'clean', mergeCommit: head });
      expect(await git('show', 'HEAD:delivered')).toBe('new');
    },
  );

  async function taskFor(
    rows: Row[],
    status: 'running' | 'completed',
    events: Row[] = [],
    owners: Row[] = [],
  ) {
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
      taskDagIssues: schema.taskDagIssues,
      repositories: schema.repositories,
    });
    const repositoryId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    fake.insert(schema.repositories, { id: repositoryId, storagePath: root });
    fake.insert(schema.tasks, {
      id: taskId,
      repositoryId,
      status,
      type: 'workflow',
      orchestrationEpoch: 0,
      worktreeBranch: 'feature',
      worktreePath: integrationFixture.path,
    });
    for (const { finished, ...owner } of owners) {
      fake.insert(schema.tasks, owner);
      if (finished)
        fake.insert(schema.taskEvents, { taskId: owner.id, eventType: 'task.cancel_finished' });
    }
    const ids = new Map<string, unknown>();
    for (const { id, issueKey, outcome, branchName, worktreePath, taskId: owner } of rows) {
      const row = fake.insert(schema.taskDagIssues, {
        taskId: owner === 'task' ? taskId : owner,
        issueKey,
        outcome,
        branchName,
        worktreePath,
      });
      ids.set(id, row.id);
    }
    // A replacement plan drops issue rows, but the task's event history survives.
    for (const event of events.filter((e) => e.eventType.startsWith('dag_issue.'))) {
      fake.insert(schema.taskEvents, {
        taskId,
        eventType: event.eventType,
        payload: {
          ...event.payload,
          issueId: ids.get(event.payload.issueId) ?? event.payload.issueId,
        },
      });
    }
    const db = fake.db as never;
    const { markTaskCancelled, releaseTaskWorktree } = await import('../queues/task-queue.js');
    if (status === 'running') expect(await markTaskCancelled(db, taskId)).toBe('cancelled');
    await releaseTaskWorktree(db, taskId, status === 'running' ? 'cancelled' : 'completed');
    return fake;
  }

  async function startCoders() {
    await git('switch', '-c', 'main');
    integrationFixture.path = path.join(root, '.haive/worktrees/feature');
    await git('worktree', 'add', integrationFixture.path, 'feature');
    const h = fixture(
      ['A', 'B', 'C'].map((key) =>
        issue(key, { outcome: 'pending', worktreePath: null, branchName: null }),
      ),
    );
    h.ctx.repoPath = root;
    await h.run();
    expect(h.rows[0]!.outcome).toBe('running');
    return h;
  }

  it('cancels a running DAG, preserving unmerged commits and unrelated worktrees', async () => {
    const h = await startCoders();
    const [locked, dirty, committed] = h.rows as [Row, Row, Row];
    await git('worktree', 'lock', locked.worktreePath);
    await writeFile(path.join(dirty.worktreePath, 'in-progress'), 'unfinished');
    await git('-C', committed.worktreePath, 'commit', '--allow-empty', '-m', 'keep');
    const tip = await git('rev-parse', committed.branchName);
    const other = path.join(root, '.haive/worktrees/feature--other');
    await git('worktree', 'add', '-b', 'feature--other', other);

    const foreign = issue('other', { taskId: crypto.randomUUID(), worktreePath: other });
    const fake = await taskFor([...h.rows, foreign], 'running', h.events);
    const list = await git('worktree', 'list', '--porcelain');
    expect(list).not.toContain('worktree ' + integrationFixture.path + '\n');
    expect(fake.rows(schema.tasks)[0]?.worktreePath).toBe(integrationFixture.path);
    expect(list).toContain(other);
    expect(list).toContain(locked.worktreePath);
    expect(await git('rev-parse', committed.branchName)).toBe(tip);
    expect.soft(list).not.toContain(dirty.worktreePath);
    expect.soft(list).not.toContain(committed.worktreePath);
    expect.soft(await git('branch', '--list', dirty.branchName)).toBe('');
    const results = fake
      .rows(schema.taskEvents)
      .filter((e) => e.eventType === 'dag_issue.worktree_cleanup')
      .map((e) => e.payload);
    expect(results).toHaveLength(3);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branch: dirty.branchName, removed: true, branchDeleted: true }),
        expect.objectContaining({
          branch: committed.branchName,
          removed: true,
          branchDeleted: false,
        }),
        expect.objectContaining({
          branch: locked.branchName,
          removed: false,
          branchDeleted: false,
        }),
      ]),
    );
    // Redelivery can retry the lock failure but must leave a replacement checkout intact.
    await git('worktree', 'unlock', locked.worktreePath);
    await git('worktree', 'add', '-b', dirty.branchName, dirty.worktreePath);
    const { releaseTaskWorktree } = await import('../queues/task-queue.js');
    await releaseTaskWorktree(
      fake.db as never,
      String(fake.rows(schema.tasks)[0]!.id),
      'cancelled',
    );
    const replay = await git('worktree', 'list', '--porcelain');
    expect(replay).toContain(dirty.worktreePath);
    expect(replay).not.toContain(locked.worktreePath);
  });

  it.each(['cancel', 'completion', 'checkpoint'] as const)(
    'keeps unpushed submodule history during DAG cleanup (%s)',
    async (scenario) => {
      const h = fixture([freshIssue('A')]);
      h.ctx.repoPath = root;
      await h.run();
      const row = h.rows[0]!;
      const dir = row.worktreePath;
      const sub = await addWorktreeSubmodule(dir, 'unpushed');
      try {
        expect(await git('-C', dir, 'status', '--porcelain')).toBe('');
        const admin = await git('-C', path.join(dir, 'mod'), 'rev-parse', '--absolute-git-dir');
        const object = () => gitRun(root, [`--git-dir=${admin}`, 'cat-file', '-t', sub.sha]);
        expect((await object()).stdout.trim()).toBe('commit');
        if (scenario === 'checkpoint') {
          Object.assign(row, { outcome: 'completed', mergeStatus: 'clean', mergedAt: new Date() });
          h.levels[0].checkpointedAt = new Date();
          expect((await h.run()).resolved).toBe(true);
          expect.soft((await object()).stdout.trim()).toBe('commit');
        }
        const status = scenario === 'cancel' ? 'running' : 'completed';
        const fake = await taskFor(h.rows, status, h.events);
        expect.soft((await object()).stdout.trim()).toBe('commit');
        expect.soft(await git('worktree', 'list', '--porcelain')).toContain(dir);
        expect.soft(await git('branch', '--list', row.branchName)).toContain(row.branchName);
        expect(fake.rows(schema.taskEvents)).toContainEqual(
          expect.objectContaining({
            eventType: 'dag_issue.worktree_cleanup',
            payload: expect.objectContaining({
              worktreePath: dir,
              cause: 'submodule_history',
              removed: false,
              branchDeleted: false,
            }),
          }),
        );
      } finally {
        await sub.cleanup();
      }
    },
  );

  it.each([
    ['unpushed', 0],
    ['unpushed', 1],
    ['pushed', 0],
    ['pushed', 1],
  ] as const)(
    'protects only unretained history after gitfile loss beside an intact sibling (%s, issue %i)',
    async (state, index) => {
      const h = await startCoders();
      const sibling = h.rows[1 - index]!.worktreePath;
      const dir = h.rows[index]!.worktreePath;
      const sub = await addWorktreeSubmodule(dir, state);
      try {
        const admin = await git('-C', path.join(dir, 'mod'), 'rev-parse', '--absolute-git-dir');
        await rm(path.join(dir, '.git'));
        const fake = await taskFor(h.rows, 'running', h.events);
        await git('worktree', 'prune', '--expire', 'now');
        const list = await git('worktree', 'list', '--porcelain');
        expect(list).not.toContain(sibling);
        expect(list).not.toContain('worktree ' + integrationFixture.path + '\n');
        const events = fake.rows(schema.taskEvents);
        const cleanup = (result: Record<string, unknown>) =>
          expect.objectContaining({
            eventType: 'dag_issue.worktree_cleanup',
            payload: expect.objectContaining({ worktreePath: dir, ...result }),
          });
        if (state === 'pushed') {
          expect(list).not.toContain(dir);
          expect(events).toContainEqual(cleanup({ removed: true }));
          await expect(readFile(path.join(dir, 'earlier'))).rejects.toMatchObject({
            code: 'ENOENT',
          });
          return;
        }
        const object = await gitRun(root, [
          `--git-dir=${admin}`,
          '--work-tree=.',
          'cat-file',
          '-t',
          sub.sha,
        ]);
        expect.soft(object.stdout.trim()).toBe('commit');
        expect
          .soft(list.split('\n\n').find((row) => row.startsWith('worktree ' + dir + '\n')))
          .toContain('locked submodule_history');
        expect
          .soft(events)
          .toContainEqual(
            cleanup({ removed: false, branchDeleted: false, cause: 'submodule_history' }),
          );
        expect(await readFile(path.join(dir, 'earlier'), 'utf8')).toBe('old');
      } finally {
        await sub.cleanup();
      }
    },
  );

  it('records a foreign lock and its remedy on cancel', async () => {
    const h = await startCoders();
    const dir = integrationFixture.path;
    const sentinel = 'private lock sentinel';
    await git('worktree', 'lock', '--reason', sentinel, dir);
    const fake = await taskFor(h.rows, 'running', h.events);
    expect(fake.rows(schema.taskEvents)).toContainEqual(
      expect.objectContaining({
        eventType: 'worktree.cleanup_deferred',
        payload: expect.objectContaining({
          taskEndReason: 'cancelled',
          reason: 'locked',
          message: expect.stringContaining("git worktree unlock '" + dir + "'"),
          worktreePath: dir,
          removed: false,
          branchDeleted: false,
        }),
      }),
    );
    expect(JSON.stringify(fake.rows(schema.taskEvents))).not.toContain(sentinel);
    expect(await git('worktree', 'list', '--porcelain')).toContain('locked ' + sentinel);
  });

  it('records the integration checkout kept for submodule history on cancel', async () => {
    const h = await startCoders();
    const dir = integrationFixture.path;
    const sub = await addWorktreeSubmodule(dir, 'unpushed');
    try {
      await rm(path.join(dir, '.git'));
      const fake = await taskFor(h.rows, 'running', h.events);
      expect(fake.rows(schema.taskEvents)).toContainEqual(
        expect.objectContaining({
          eventType: 'worktree.cleanup_deferred',
          payload: expect.objectContaining({
            reason: 'submodule_history',
            taskEndReason: 'cancelled',
            worktreePath: dir,
            branch: 'feature',
          }),
        }),
      );
      expect(await sub.read()).toBe('commit');
    } finally {
      await sub.cleanup();
    }
  });

  it('keeps an issue with an unreadable index without recording Git stderr', async () => {
    const h = fixture([freshIssue('A')]);
    h.ctx.repoPath = root;
    await h.run();
    const { worktreePath, branchName } = h.rows[0]!;
    const real = vi.mocked(gitRun).getMockImplementation()!;
    vi.mocked(gitRun).mockImplementation(async (...args) =>
      args[0] === worktreePath && args[1].includes('--stage')
        ? { ...success, code: 128, stderr: 'private stderr' }
        : real(...args),
    );
    const fake = await taskFor(h.rows, 'running', h.events);
    const events = fake
      .rows(schema.taskEvents)
      .filter((e) => e.eventType === 'dag_issue.worktree_cleanup');
    expect(events).toMatchObject([
      { payload: { cause: 'submodule_history', removed: false, branchDeleted: false } },
    ]);
    expect(JSON.stringify(events)).not.toContain('private stderr');
    expect(await readFile(path.join(worktreePath, 'earlier'), 'utf8')).toBe('old');
    expect(await git('branch', '--list', branchName)).toContain(branchName);
  });

  it('keeps an adopted branch, an adopted checkout and a shared issue tree on cancel', async () => {
    await git('branch', 'feature--A', integrationTip);
    const adopted = path.join(root, '.haive/worktrees/feature--B');
    await git('worktree', 'add', '-b', 'feature--B', adopted, integrationTip);
    const h = await startCoders();
    const shared = { ...h.rows[2], id: 'other', taskId: crypto.randomUUID() };
    const records = h.events.filter((e) => e.payload?.worktreePath === adopted);
    expect.soft(records.map((e) => e.eventType)).toEqual(['dag_issue.worktree_adopted']);
    const fake = await taskFor([...h.rows, shared], 'running', h.events, [
      { id: shared.taskId, status: 'running' },
    ]);
    expect(fake.rows(schema.taskEvents)).toContainEqual(
      expect.objectContaining({
        eventType: 'dag_issue.worktree_cleanup',
        payload: expect.objectContaining({
          reason: 'cancelled',
          worktreePath: adopted,
          cause: 'unconfirmed_owner',
          removed: false,
          branchDeleted: false,
        }),
      }),
    );
    const list = await git('worktree', 'list', '--porcelain');
    expect(list).not.toContain(h.rows[0]!.worktreePath);
    expect(await git('rev-parse', 'feature--A')).toBe(integrationTip);
    expect(list).toContain(adopted);
    expect(list).toContain(h.rows[2]!.worktreePath);
  });

  it('ignores released issue and task paths but waits for unfinished cancellation', async () => {
    const h = await startCoders();
    const [a, b, c] = h.rows as [Row, Row, Row];
    const owners = [
      { id: crypto.randomUUID(), status: 'completed', worktreePath: a.worktreePath },
      { id: crypto.randomUUID(), status: 'cancelled', finished: true },
      { id: crypto.randomUUID(), status: 'cancelled' },
    ];
    const previous = h.rows.map((row, i) => ({ ...row, id: 'older-' + i, taskId: owners[i]!.id }));
    await taskFor([...h.rows, ...previous], 'running', h.events, owners);
    const list = await git('worktree', 'list', '--porcelain');
    expect.soft(list).not.toContain(a.worktreePath);
    expect.soft(list).not.toContain(b.worktreePath);
    expect(list).toContain(c.worktreePath);
  });

  function freshIssue(key: string) {
    return issue(key, { outcome: 'pending', worktreePath: null, branchName: null });
  }

  describe('DAG worktree adoption', () => {
    async function existingCheckout() {
      const dir = path.join(root, '.haive/worktrees/feature--A');
      await git('worktree', 'add', '-b', 'feature--A', dir, integrationTip);
      return dir;
    }

    it('refuses local edits before adoption and preserves both files', async () => {
      const dir = await existingCheckout();
      await writeFile(path.join(dir, 'earlier'), 'modified');
      await writeFile(path.join(dir, 'local'), 'untracked');
      const h = fixture([freshIssue('A')]);
      h.ctx.repoPath = root;
      const run = {
        taskId: 'task',
        taskStepId: 'step',
        mode: 'dag_parallel',
        agentTitle: 'A · Coder — A',
        supersededAt: new Date(),
      };
      h.invocations.push(
        { ...run, taskId: 'another-task' },
        { ...run, taskStepId: 'another-step' },
        { ...run, mode: 'cli' },
        { ...run, agentTitle: 'B · Coder — B' },
        { ...run, agentTitle: 'A · Reviewer — A' },
      );
      const refusal = /\.haive\/worktrees\/feature--A.*preserve.*commit.*move.*aside.*retry/i;
      await expect(h.run()).rejects.toThrow(refusal);
      expect(h.rows[0]).toMatchObject({
        outcome: 'failed_unrecoverable',
        errorMessage: expect.stringMatching(refusal),
      });
      expect(h.enqueued).toEqual([]);
      expect(await git('-C', dir, 'status', '--porcelain')).toBe('M earlier\n?? local');
      expect(await git('-C', dir, 'diff', '--cached', '--name-only')).toBe('');
      expect(await readFile(path.join(dir, 'earlier'), 'utf8')).toBe('modified');
      expect(await readFile(path.join(dir, 'local'), 'utf8')).toBe('untracked');
      expect(await git('rev-parse', 'feature--A')).toBe(integrationTip);
      expect(await git('rev-parse', 'HEAD')).toBe(integrationTip);
    });

    it('re-dispatches a killed coder with edits in its published pre-deploy checkout', async () => {
      const dir = await existingCheckout();
      const h = fixture([issue('A', { outcome: 'pending', worktreePath: dir })]);
      h.ctx.repoPath = root;
      await h.run();
      await writeFile(path.join(dir, 'earlier'), 'partial');
      Object.assign(h.invocations[0]!, {
        startedAt: new Date(),
        endedAt: new Date(),
        exitCode: 137,
      });
      await h.run();
      expect(h.enqueued).toHaveLength(2);
      expect(await readFile(path.join(dir, 'earlier'), 'utf8')).toBe('partial');
    });

    async function acceptAndCheckCommits(retry: ReturnType<typeof fixture>) {
      Object.assign(retry.invocations.at(-1)!, {
        startedAt: new Date(),
        endedAt: new Date(),
        exitCode: 0,
        parsedOutput: { issue_id: 'A', outcome: 'completed', files_modified: [] },
      });
      expect((await retry.run()).resolved).toBe(true);
      expect(retry.rows[0]!.mergeStatus).toBe('clean');
      for (const ref of ['refs/heads/feature--A', 'HEAD']) {
        expect(await git('show', `${ref}:earlier`)).toBe('modified');
        expect(await git('show', `${ref}:local`)).toBe('untracked');
      }
    }

    it('keeps prior coder edits after the device number changes', async () => {
      const first = fixture([freshIssue('A')]);
      first.ctx.repoPath = root;
      await first.run();
      const dir = first.rows[0]!.worktreePath;
      await writeFile(path.join(dir, 'earlier'), 'modified');
      await writeFile(path.join(dir, 'local'), 'untracked');
      const retry = fixture([freshIssue('A')]);
      retry.ctx.repoPath = root;
      for (const event of first.events) {
        if (event.payload?.worktreePath === dir) event.payload.dev = '99999999';
        retry.events.push(event);
      }
      await retry.run();
      expect(retry.enqueued).toHaveLength(1);
      await acceptAndCheckCommits(retry);
    });

    // A settled batch drops the published path on Retry. Exercise the real reset with
    // UUIDs, then return the retained invocation and reopened issue to the executor fixture.
    async function resetSettledIssue(h: ReturnType<typeof fixture>) {
      const fake = createFakeDb({
        tasks: schema.tasks,
        taskSteps: schema.taskSteps,
        cliInvocations: schema.cliInvocations,
        taskStepAgentMinings: schema.taskStepAgentMinings,
        taskDagPlans: schema.taskDagPlans,
        taskDagLevels: schema.taskDagLevels,
        taskDagIssues: schema.taskDagIssues,
        dagAgentRuns: schema.dagAgentRuns,
      });
      const taskId = crypto.randomUUID();
      const taskStepId = crypto.randomUUID();
      const id = crypto.randomUUID();
      const levelId = crypto.randomUUID();
      fake.insert(schema.tasks, { id: taskId, orchestrationEpoch: 0 });
      fake.insert(schema.taskSteps, {
        id: taskStepId,
        taskId,
        stepId: 'custom.execute',
        status: 'failed',
        round: 0,
        runSeq: 0,
      });
      const plan = fake.insert(schema.taskDagPlans, {
        taskId,
        executionBatch: { levelId, issueIds: [id], settledIssueIds: [id] },
      });
      fake.insert(schema.taskDagLevels, {
        id: levelId,
        dagPlanId: plan.id,
        level: 0,
        checkpointedAt: null,
      });
      const run = h.invocations[0]!;
      const invocation = fake.insert(schema.cliInvocations, {
        taskId,
        taskStepId,
        mode: run.mode,
        agentTitle: run.agentTitle,
        startedAt: new Date(),
        endedAt: new Date(),
        supersededAt: null,
      });
      fake.insert(schema.taskDagIssues, {
        id,
        taskId,
        dagPlanId: plan.id,
        level: 0,
        issueKey: 'A',
        title: 'A',
        worktreePath: h.rows[0]!.worktreePath,
        branchName: 'feature--A',
        cliInvocationId: invocation.id,
        outcome: 'failed_unrecoverable',
        resolution: null,
      });
      await resetStepAndDownstream(
        fake.db as never,
        taskId,
        'custom.execute',
        0,
        0,
        false,
        [],
        null,
      );
      const reopened = fake.rows(schema.taskDagIssues)[0]!;
      expect(reopened).toMatchObject({
        outcome: 'pending',
        worktreePath: null,
        cliInvocationId: null,
      });
      const prior = fake.rows(schema.cliInvocations)[0]!;
      expect(prior).toMatchObject({ taskId, taskStepId, supersededAt: expect.any(Date) });
      const retry = fixture([
        issue('A', {
          outcome: reopened.outcome,
          worktreePath: reopened.worktreePath,
          branchName: reopened.branchName,
          cliInvocationId: reopened.cliInvocationId,
        }),
      ]);
      retry.ctx.repoPath = root;
      retry.invocations.push({ ...prior, taskId: 'task', taskStepId: 'step' });
      retry.events.push(...h.events);
      return retry;
    }

    it.each(['pre-deploy', 'adopted'])(
      'commits %s coder edits after a settled issue reset',
      async (kind) => {
        const dir = await existingCheckout();
        const first = fixture([
          kind === 'pre-deploy'
            ? issue('A', { outcome: 'pending', worktreePath: dir })
            : freshIssue('A'),
        ]);
        first.ctx.repoPath = root;
        await first.run();
        expect(first.enqueued).toHaveLength(1);
        const journal = first.events.filter((e) => e.eventType.startsWith('dag_issue.worktree_'));
        expect
          .soft(journal.map((e) => e.eventType))
          .toEqual(kind === 'pre-deploy' ? [] : ['dag_issue.worktree_adopted']);
        await writeFile(path.join(dir, 'earlier'), 'modified');
        await writeFile(path.join(dir, 'local'), 'untracked');
        const retry = await resetSettledIssue(first);
        await retry.run();
        expect(retry.enqueued).toHaveLength(1);
        await acceptAndCheckCommits(retry);
      },
    );

    it('records adoption before carry so interrupted setup can resume without a coder', async () => {
      const dir = await existingCheckout();
      const h = fixture([freshIssue('A')]);
      h.ctx.repoPath = root;
      const copy = vi.spyOn(carry, 'carryUntrackedForTask').mockImplementationOnce(async () => {
        await writeFile(path.join(dir, 'carried'), 'setup');
        throw new Error('interrupted setup');
      });
      try {
        await expect(h.run()).rejects.toThrow('interrupted setup');
      } finally {
        copy.mockRestore();
      }
      expect(h.rows[0]!.worktreePath).toBeNull();
      expect(h.invocations).toEqual([]);
      expect.soft(h.events).toContainEqual(
        expect.objectContaining({
          eventType: 'dag_issue.worktree_adopted',
          payload: expect.objectContaining({
            issueKey: 'A',
            branch: 'feature--A',
            worktreePath: dir,
          }),
        }),
      );
      await h.run();
      expect(h.enqueued).toHaveLength(1);
      expect(await readFile(path.join(dir, 'carried'), 'utf8')).toBe('setup');
    });

    it('stops before publication or dispatch if the adoption insert fails', async () => {
      await existingCheckout();
      const h = fixture([freshIssue('A')]);
      h.ctx.repoPath = root;
      h.fault((table, patch) => {
        if (table === schema.taskEvents && patch.eventType === 'dag_issue.worktree_adopted')
          throw new Error('adoption insert failed');
      });
      await expect(h.run()).rejects.toThrow('adoption insert failed');
      expect(h.rows[0]!.worktreePath).toBeNull();
      expect(h.enqueued).toEqual([]);
    });

    it('dispatches in a clean pre-deploy checkout without a journal', async () => {
      const dir = path.join(root, '.haive/worktrees/feature--A');
      await git('worktree', 'add', '-b', 'feature--A', dir, integrationTip);
      const h = fixture([issue('A', { outcome: 'pending', worktreePath: dir })]);
      h.ctx.repoPath = root;
      await h.run();
      expect(h.enqueued).toHaveLength(1);
    });

    it('refuses an untracked file in a replacement at the same path when no coder ran', async () => {
      const first = fixture([freshIssue('A')]);
      first.ctx.repoPath = root;
      await first.run();
      const dir = first.rows[0]!.worktreePath;
      await git('worktree', 'move', dir, dir + '-old');
      await git('-C', dir + '-old', 'switch', '--detach');
      await git('worktree', 'add', dir, 'feature--A');
      await writeFile(path.join(dir, 'local'), 'untracked');
      const h = fixture([freshIssue('A')]);
      h.ctx.repoPath = root;
      // Only the journal carries over. A Coder invocation for the issue would be evidence
      // that the edits are the task's own, and the replacement would then be accepted.
      h.events.push(...first.events);
      await expect(h.run()).rejects.toThrow(/preserve.*retry/i);
      expect(h.enqueued).toEqual([]);
    });

    it('refuses adoption when Git cannot verify a tracked file', async () => {
      const dir = path.join(root, '.haive/worktrees/feature--A');
      await git('worktree', 'add', '-b', 'feature--A', dir, integrationTip);
      await git('-C', dir, 'update-index', '--assume-unchanged', 'earlier');
      const h = fixture([freshIssue('A')]);
      h.ctx.repoPath = root;
      await expect(h.run()).rejects.toThrow(/cannot confirm.*clean.*move.*aside.*retry/i);
      expect(h.rows[0]!.errorMessage).not.toMatch(/commit/i);
      expect(h.enqueued).toEqual([]);
    });
  });

  it('recovers ownership after a restart between Git add and path publication', async () => {
    const h = fixture([freshIssue('A')]);
    h.ctx.repoPath = root;
    const real = vi.mocked(gitRun).getMockImplementation()!;
    let intent: Row | undefined;
    vi.mocked(gitRun).mockImplementation(async (...args) => {
      if (args[1].includes('worktree') && args[1].includes('add'))
        intent = h.events.find((e) => e.eventType === 'dag_issue.worktree_create')?.payload;
      return real(...args);
    });
    h.fault((table, patch) => {
      if (table === schema.taskDagIssues && patch.worktreePath) throw new Error('lost publication');
    });
    await expect(h.run()).rejects.toThrow('lost publication');
    expect(h.rows[0]!.worktreePath).toBeNull();
    h.fault();
    await h.run();
    const dir = h.rows[0]!.worktreePath;
    expect
      .soft(intent)
      .toMatchObject({ branch: 'feature--A', worktreePath: dir, createBranch: true });
    await taskFor(h.rows, 'running', h.events);
    expect.soft(await git('worktree', 'list', '--porcelain')).not.toContain(dir);
    expect(await git('branch', '--list', 'feature--A')).toBe('');
  });

  it('inherits its checkout and its branch across new issue ids after a failed attempt', async () => {
    const h = await startCoders();
    await git('worktree', 'remove', h.rows[1]!.worktreePath);
    const retry = fixture(['A', 'B'].map((key) => ({ ...freshIssue(key), id: 'new-' + key })));
    retry.ctx.repoPath = root;
    retry.events.push(...h.events);
    await retry.run();
    await taskFor(retry.rows, 'running', retry.events);
    expect.soft(await git('worktree', 'list', '--porcelain')).not.toContain('feature--A');
    expect(await git('branch', '--list', 'feature--A', 'feature--B')).toBe('');
  });

  it('reports and keeps a pre-deploy checkout and a branch without ownership records', async () => {
    const h = await startCoders();
    const dir = h.rows[0]!.worktreePath;
    await writeFile(path.join(dir, 'personal'), 'keep');
    await git('worktree', 'remove', h.rows[1]!.worktreePath);
    const fake = await taskFor(h.rows, 'running');
    expect.soft(await git('branch', '--list', 'feature--B')).toContain('feature--B');
    expect
      .soft(
        fake.rows(schema.taskEvents).filter((e) => e.eventType === 'dag_issue.worktree_cleanup'),
      )
      .toMatchObject(
        h.rows.map(() => ({
          payload: { cause: 'unconfirmed_owner', removed: false, branchDeleted: false },
        })),
      );
    expect(await readFile(path.join(dir, 'personal'), 'utf8')).toBe('keep');
  });

  it('finishes interrupted removal with a missing gitfile or a stale registration and spares a replacement', async () => {
    const h = await startCoders();
    const [gone, partial, replaced] = h.rows.map((r) => String(r.worktreePath)) as [
      string,
      string,
      string,
    ];
    await rm(path.join(partial, '.git'));
    await rm(gone, { recursive: true });
    await rename(replaced, replaced + '-old');
    await mkdir(replaced);
    await writeFile(path.join(replaced, 'personal'), 'keep');
    expect(await git('worktree', 'list', '--porcelain')).toContain(gone);
    await taskFor(h.rows, 'running', h.events);
    expect.soft(await git('branch', '--list', 'feature--A', 'feature--B')).toBe('');
    const list = await git('worktree', 'list', '--porcelain');
    expect.soft(list).not.toContain(gone);
    expect.soft(list).not.toContain(partial);
    expect(await readFile(path.join(replaced, 'personal'), 'utf8')).toBe('keep');
    await expect(readFile(path.join(replaced, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(partial, 'earlier'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('records a fresh checkout for a reopened issue whose path survived removal', async () => {
    const dir = path.join(root, '.haive/worktrees/feature--A');
    await git('branch', 'feature--A', integrationTip);
    const h = fixture([issue('A', { outcome: 'pending', worktreePath: dir })]);
    h.ctx.repoPath = root;
    await h.run();
    expect(h.rows[0]!.outcome).toBe('running');
    expect(await git('worktree', 'list', '--porcelain')).toContain(dir);
    await taskFor(h.rows, 'running', h.events);
    expect(await git('worktree', 'list', '--porcelain')).not.toContain(dir);
    expect(await git('rev-parse', 'feature--A')).toBe(integrationTip);
  });

  it('refuses late publication and lets cancellation find the interrupted add from its intent', async () => {
    const h = fixture([freshIssue('A')]);
    h.ctx.repoPath = root;
    const real = vi.mocked(gitRun).getMockImplementation()!;
    const section = await import('../repo/dag-worktree-section.js');
    const enter = section.withDagWorktree;
    const queued = Promise.withResolvers<void>();
    let cancellation: Promise<unknown> | undefined;
    vi.mocked(gitRun).mockImplementation(async (...args) => {
      if (args[1].includes('worktree') && args[1].includes('add')) {
        // Hold Git until cancellation has read the intent and queued behind the add.
        h.step.status = 'failed';
        const spy = vi.spyOn(section, 'withDagWorktree').mockImplementation((path, use) => {
          queued.resolve();
          return enter(path, use);
        });
        try {
          cancellation = taskFor([], 'running', h.events);
          await Promise.race([
            queued.promise,
            cancellation.then(() => {
              throw new Error('Cancel finished before add');
            }),
          ]);
        } finally {
          spy.mockRestore();
        }
      }
      return real(...args);
    });
    await expect(h.run()).rejects.toBeInstanceOf(StepSupersededError);
    expect(h.rows[0]!.worktreePath).toBeNull();
    expect(h.enqueued).toEqual([]);
    await cancellation;
    expect(await git('branch', '--list', 'feature--A')).toBe('');
  });

  it('records only the path and structural diagnostics on a failed issue removal', async () => {
    const h = await startCoders();
    const dir = h.rows[0]!.worktreePath;
    const failure = Object.assign(new Error('private stderr'), { code: 'EACCES' });
    const remove = vi.spyOn(fsSafe, 'removeNoFollow').mockRejectedValueOnce(failure);
    try {
      const fake = await taskFor(h.rows, 'running', h.events);
      const event = fake
        .rows(schema.taskEvents)
        .find((e) => e.eventType === 'dag_issue.worktree_cleanup');
      expect(event?.payload).toMatchObject({
        worktreePath: dir,
        cause: 'removal_failed',
        name: 'Error',
        code: 'EACCES',
        removed: false,
        branchDeleted: false,
      });
      expect(JSON.stringify(event)).not.toContain('private stderr');
    } finally {
      remove.mockRestore();
    }
  });

  it('keeps adopted and pre-deploy edits at level end and removes only the owned tree', async () => {
    const adopted = path.join(root, '.haive/worktrees/feature--A');
    await git('worktree', 'add', '-b', 'feature--A', adopted, integrationTip);
    const h = await startCoders();
    const legacy = h.rows[1]!.worktreePath;
    const owned = h.rows[2]!.worktreePath;
    // A worker deployed mid-level sees B's published path without its creation events.
    for (const event of [...h.events]) {
      if (event.payload?.worktreePath === legacy) h.events.splice(h.events.indexOf(event), 1);
    }
    for (const dir of [adopted, legacy]) {
      await writeFile(path.join(dir, 'earlier'), 'uncommitted');
      await writeFile(path.join(dir, 'local'), 'untracked');
      expect(await git('-C', dir, 'status', '--porcelain')).toBe('M earlier\n?? local');
    }
    // Resume after the merges, before the checkpoint. No commit should consume these edits.
    for (const row of h.rows)
      Object.assign(row, { outcome: 'completed', mergeStatus: 'clean', mergedAt: new Date() });
    expect((await h.run()).resolved).toBe(true);
    expect(h.checkpoints).toEqual(['level-0']);
    const list = await git('worktree', 'list', '--porcelain');
    for (const dir of [adopted, legacy]) {
      expect.soft(list).toContain(dir);
      await expect.soft(readFile(path.join(dir, 'earlier'), 'utf8')).resolves.toBe('uncommitted');
      await expect.soft(readFile(path.join(dir, 'local'), 'utf8')).resolves.toBe('untracked');
      const kept = h.events.filter(
        (e) => e.eventType === 'dag_issue.worktree_cleanup' && e.payload.worktreePath === dir,
      );
      expect
        .soft(kept.map((e) => e.payload))
        .toMatchObject([
          { reason: 'level', removed: false, branchDeleted: false, cause: 'unconfirmed_owner' },
        ]);
    }
    expect(list).not.toContain(owned);
    expect(await git('rev-parse', 'feature--C')).toBe(integrationTip);
  });

  it('retries a missed level removal on completion and respects the integration keep choice', async () => {
    const h = await startCoders();
    const dir = h.rows[0]!.worktreePath;
    for (const row of h.rows)
      Object.assign(row, { outcome: 'completed', mergeStatus: 'clean', mergedAt: new Date() });
    h.levels[0].checkpointedAt = new Date();
    const real = vi.mocked(gitRun).getMockImplementation()!;
    // Lock just as removal starts so Git itself refuses after the ownership check.
    vi.mocked(gitRun).mockImplementation(async (...args) => {
      if (args[1].includes('remove') && args[1].includes(dir))
        await git('worktree', 'lock', '--reason', 'private diagnostic', dir);
      return real(...args);
    });
    expect((await h.run()).resolved).toBe(true);
    await useRealGit();
    const event = h.events.find(
      (e) => e.eventType === 'dag_issue.worktree_cleanup' && e.payload.worktreePath === dir,
    );
    expect(event?.payload).toEqual({
      reason: 'level',
      issueId: h.rows[0]!.id,
      issueKey: 'A',
      branch: 'feature--A',
      worktreePath: dir,
      cause: 'removal_failed',
      name: 'GitError',
      code: 128,
      removed: false,
      branchDeleted: false,
    });
    await git('worktree', 'unlock', dir);
    expect(await git('worktree', 'list', '--porcelain')).toContain(dir);
    await taskFor(h.rows, 'completed', h.events);
    expect(await git('worktree', 'list', '--porcelain')).toContain(
      'worktree ' + integrationFixture.path + '\n',
    );
    expect(await git('worktree', 'list', '--porcelain')).not.toContain(dir);
    expect(await git('rev-parse', 'HEAD')).toBe(integrationTip);
    expect(await git('rev-parse', 'feature--A')).toBe(integrationTip);
  });

  it('attaches the existing issue and forks a new one from the integration branch', async () => {
    const pending = { outcome: 'pending', worktreePath: null, branchName: null };
    const h = fixture([issue('D', pending), issue('E', pending)]);
    h.ctx.repoPath = root;
    await h.run();
    for (const [row, tip] of [
      [h.rows[0]!, issueTip],
      [h.rows[1]!, integrationTip],
    ] as const) {
      expect(row.branchName).toBe(`feature--${row.issueKey}`);
      expect(await git('-C', row.worktreePath, 'symbolic-ref', 'HEAD')).toBe(
        `refs/heads/${row.branchName}`,
      );
      expect(await git('-C', row.worktreePath, 'rev-parse', 'HEAD')).toBe(tip);
    }
  });

  it.each([true, false])(
    'refuses a detached issue tip without switching it (path recorded=%s)',
    async (recorded) => {
      const dir = path.join(root, '.haive/worktrees/feature--D');
      await git('worktree', 'add', '--detach', dir, issueTip);
      const h = fixture([issue('D', { outcome: 'pending', worktreePath: recorded ? dir : null })]);
      h.ctx.repoPath = root;
      await expect(h.run()).rejects.toThrow(/\.haive\/worktrees\/feature--D.*switch.*feature--D/i);
      expect(h.enqueued).toEqual([]);
      expect(await git('-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
      expect(await git('-C', dir, 'rev-parse', 'HEAD')).toBe(issueTip);
    },
  );

  it.each([false, true])(
    'leaves no issue worktree when another checkout holds the branch (bisect=%s)',
    async (bisect) => {
      const holder = path.join(root, 'held');
      await git('worktree', 'add', holder, 'feature--D');
      if (bisect) await git('-C', holder, 'bisect', 'start', 'HEAD', 'HEAD~2');
      const h = fixture([issue('D', { outcome: 'pending', worktreePath: null, branchName: null })]);
      h.ctx.repoPath = root;
      await expect
        .soft(h.run())
        .rejects.toThrow(/\.haive\/worktrees\/feature--D.*git worktree list/);
      expect(await git('worktree', 'list', '--porcelain')).not.toContain('.haive/worktrees/');
      expect(h.enqueued).toEqual([]);
    },
  );
});

it('real git leaves a no-change branch unmerged while a sibling commit lands once despite a tag', async () => {
  const realGit =
    await vi.importActual<typeof import('../repo/git-exec.js')>('../repo/git-exec.js');
  const realMerge = await vi.importActual<typeof import('./git-merge.js')>('./git-merge.js');
  vi.mocked(gitRun).mockImplementation(realGit.gitRun);
  vi.mocked(openMerge).mockImplementation(realMerge.openMerge);
  const root = await mkdtemp(path.join(tmpdir(), 'dag-record-git-'));
  try {
    const git = async (...args: string[]) => {
      const r = await realGit.gitRun(root, args);
      if (r.code !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    await git('init', '-b', 'feature');
    await writeFile(path.join(root, '.gitignore'), '/A/\n/D/\n');
    await writeFile(path.join(root, 'base.txt'), 'base\n');
    await git('add', '.');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-m',
      'fixture: base',
    );
    await git('worktree', 'add', '-b', 'feature--A', path.join(root, 'A'));
    await git('worktree', 'add', '-b', 'feature--D', path.join(root, 'D'));
    await git('tag', 'feature--D', 'HEAD');
    await writeFile(path.join(root, 'D', 'delivered.txt'), 'delivered\n');
    integrationFixture.path = root;
    const h = fixture([
      issue('A', { worktreePath: path.join(root, 'A') }),
      issue('D', { worktreePath: path.join(root, 'D') }),
    ]);
    h.ctx.repoPath = root;
    expect((await h.run()).resolved).toBe(true);
    expect(h.rows[0]).toMatchObject({ mergeStatus: null, mergedAt: null });
    expect(issueNoChange(h.rows[0] as never)).toBe(true);
    expect(h.rows[1]?.mergeStatus).toBe('clean');
    expect(await git('show', 'HEAD:delivered.txt')).toBe('delivered');
    const tip = await git('rev-parse', 'HEAD');
    expect((await h.run()).resolved).toBe(true);
    expect(await git('rev-parse', 'HEAD')).toBe(tip);
    expect(openMerge).toHaveBeenCalledTimes(1);
    expect(h.checkpoints).toEqual(['level-0']);
    expect(await loadDagOutcomeCounts(h.db, 'task')).toEqual({
      total: 2,
      split: 0,
      merged: 1,
      noChange: 1,
      failed: 0,
      refused: 0,
      dispatchRefused: 0,
      blocked: 0,
      skipped: 0,
      unconfirmed: 0,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['coder', { outcome: 'pending' }],
  ['reviewer', {}],
  ['issue advisor', failure],
  ['replanner', { ...failure, lastAdvisorAction: 'ESCALATE_TO_REPLAN' }],
] as const)(
  'fails and releases a DAG %s dispatch on 40P01 even with a task attempt left',
  async (_, patch) => {
    const h = fixture([issue('A', patch)], true);
    Object.assign(h.step, { taskId: 'task', stepId: 'custom.execute', detectOutput: {} });
    const enqueue = vi
      .spyOn(h.params.deps, 'enqueueCliInvocation')
      .mockRejectedValueOnce(Object.assign(new Error('enqueue failed'), { code: '40P01' }));
    const result = await advanceStep({
      ...h.params,
      db: h.db,
      repoPath: '/repo',
      stepDef: h.stepDef,
      moduleDeactivation: null,
      canRetry: true,
    } as never);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: 'failed', row: { status: 'failed' } });
    expect(h.invocations).toMatchObject([
      { id: enqueue.mock.calls[0]![0].invocationId, supersededAt: expect.any(Date) },
    ]);
  },
);

it.each([undefined, 'fail-step', 'record-and-continue'])(
  'apply publishes counts only for the opt-in policy (%s)',
  async (policy) => {
    const h = fixture([issue('D', { mergeStatus: 'clean', mergedAt: new Date() })]);
    h.levels[0].checkpointedAt = new Date();
    Object.assign(h.step, {
      taskId: 'task',
      stepId: 'custom.execute',
      detectOutput: {},
      formSchema: null,
      formValues: null,
    });
    Object.assign(h.stepDef, { apply: async () => ({ ran: true }) });
    h.stepDef.dagExecute.failurePolicy = policy as string;
    const result = await advanceStep({
      ...h.params,
      db: h.db,
      repoPath: '/repo',
      workspacePath: '/repo',
      stepDef: h.stepDef,
      moduleDeactivation: null,
    } as never);
    expect(result.status).toBe('done');
    if (policy === 'record-and-continue')
      expect(h.step.output).toMatchObject({
        ran: true,
        dagOutcomes: { total: 1, merged: 1, failed: 0, refused: 0, blocked: 0, noChange: 0 },
      });
    else expect(h.step.output).toEqual({ ran: true });
  },
);

it.each(['fail-step', 'record-and-continue'])(
  'handles an unresolved failure on the escalation re-read under %s',
  async (policy) => {
    const h = fixture(
      [
        issue('A', { resolution: 'approved' }),
        issue('B', failure),
        issue('D', { resolution: 'approved' }),
      ],
      true,
    );
    h.stepDef.dagExecute.failurePolicy = policy;
    const r = await h.escalate([
      issue('A', { ...failure, lastAdvisorAction: 'ESCALATE_TO_REPLAN' }),
    ]);
    expect(r.status).toBe(policy === 'record-and-continue' ? 'ok' : 'aborted');
    expect(h.enqueued).toEqual([]);
    if (policy === 'record-and-continue') {
      expect((await h.run()).resolved).toBe(true);
      expect(openMerge).toHaveBeenCalledTimes(2);
    }
  },
);

for (const policy of ['fail-step', 'record-and-continue'] as const) {
  it('keeps missing coder configuration hard under ' + policy, async () => {
    const h = fixture([issue('A', { outcome: 'pending' })]);
    h.stepDef.dagExecute.failurePolicy = policy;
    vi.mocked(resolveTaskDispatch).mockResolvedValue({
      mode: 'skip',
      reason: 'no configuration',
    } as never);
    expect((await h.run()).resolved).toBe(false);
    expect(h.step.errorMessage).toContain('no cli provider available');
    expect(h.checkpoints).toEqual([]);
    expect(h.enqueued).toEqual([]);
  });
  it('F5 bounds provider diagnostics to fifty under ' + policy, async () => {
    const h = fixture([issue('D')]);
    h.stepDef.dagExecute.failurePolicy = policy;
    for (let i = 0; i < 50; i++)
      h.invocations.push({
        id: `benign-${i}`,
        taskStepId: 'step',
        endedAt: new Date(100 - i),
        errorMessage: 'ordinary diagnostic',
      });
    h.invocations.push({
      id: 'fatal',
      taskStepId: 'step',
      endedAt: new Date(1),
      errorMessage: PROVIDER_FATAL_HEADLINES.auth,
    });
    expect((await h.run()).resolved).toBe(true);
    expect(h.step.errorMessage).toBeUndefined();
    expect(openMerge).toHaveBeenCalledTimes(1);
  });
}

it.each(['before result write', 'after result write'])(
  'recovers coder ingestion %s without another coder',
  async (point) => {
    const h = fixture([issue('A', { outcome: 'running', cliInvocationId: 'coder' })]);
    h.invocations.push({
      id: 'coder',
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 0,
      parsedOutput: {
        issue_id: 'A',
        outcome: 'completed',
        concerns: '',
        files_modified: ['a.ts'],
        debt_items: [],
      },
    });
    h.fault((table, patch) => {
      if (
        (point === 'before result write' &&
          table === schema.taskDagIssues &&
          patch.outcome === 'completed') ||
        (point === 'after result write' && table === schema.cliInvocations && patch.consumedAt)
      )
        throw new Error('ingest crash');
    });
    await expect(h.run()).rejects.toThrow('ingest crash');
    h.fault();
    expect((await h.run()).resolved).toBe(true);
    expect(h.enqueued).toEqual([]);
    expect(openMerge).toHaveBeenCalledTimes(1);
  },
);

it('blocks a dependent when an advisor is the first agent refused, while later independent work merges', async () => {
  const h = fixture(
    [
      issue('A', failure),
      issue('B', {
        level: 1,
        outcome: 'pending',
        worktreePath: null,
        branchName: null,
        dependsOn: ['A'],
      }),
      issue('D', { level: 1, resolution: 'approved' }),
    ],
    true,
  );
  h.invocations.push({
    id: 'advisor-refused',
    startedAt: new Date(),
    endedAt: new Date(),
    exitCode: 1,
    errorMessage: PROVIDER_FATAL_HEADLINES.content_filter,
  });
  h.runs.push({
    id: 'advice',
    dagIssueId: 'A',
    role: 'issue_advisor',
    cliInvocationId: 'advisor-refused',
    consumedAt: null,
  });
  expect((await h.run()).resolved).toBe(true);
  expect(issueBlocked(h.rows[1] as never)).toBe(true);
  expect(h.runs[0]).toMatchObject({ status: 'done', consumedAt: expect.any(Date) });
  expect(h.enqueued).toEqual([]);
  expect(vi.mocked(openMerge).mock.calls.map((c) => c[1])).toEqual(['refs/heads/feature--D']);
});

for (const policy of ['fail-step', 'record-and-continue'] as const) {
  if (policy === 'record-and-continue')
    it.each(['advisor', 'replanner'])(
      'does not interpret a started %s crash as a legitimate decision under ' + policy,
      async (role) => {
        const h = fixture([issue('A', failure)], true);
        h.stepDef.dagExecute.failurePolicy = policy;
        h.invocations.push({
          id: 'crashed',
          startedAt: new Date(),
          endedAt: new Date(),
          exitCode: 137,
          errorMessage: null,
          parsedOutput: null,
        });
        if (role === 'replanner') h.plan.replannerInvocationId = 'crashed';
        else
          h.runs.push({
            id: 'advice',
            dagIssueId: 'A',
            role: 'issue_advisor',
            cliInvocationId: 'crashed',
            consumedAt: null,
          });
        await expect(h.run()).rejects.toThrow(/interrupted/);
        expect(h.plan.replannerInvocations).toBe(0);
        expect(h.checkpoints).toEqual([]);
        expect(h.enqueued).toEqual([]);
      },
    );
}

for (const policy of ['fail-step', 'record-and-continue']) {
  for (const role of ['advisor', 'replanner']) {
    it.each(['permission denied', PROVIDER_FATAL_HEADLINES.server_error])(
      `F1 frees a superseded ${role} after Retry under ${policy}: %s`,
      async (errorMessage) => {
        const h = fixture([issue('A', failure)], true);
        h.stepDef.dagExecute.failurePolicy = policy;
        h.invocations.push({
          id: 'old',
          startedAt: new Date(),
          endedAt: new Date(),
          supersededAt: new Date(),
          exitCode: 1,
          errorMessage,
        });
        if (role === 'replanner') {
          h.plan.replannerInvocationId = 'old';
          h.rows[0]!.lastAdvisorAction = 'ESCALATE_TO_REPLAN';
          expect((await h.escalate()).status).toBe('reloop');
          expect(h.plan.replannerInvocationId).toBeNull();
          expect(h.invocations[0]!.consumedAt).toBeInstanceOf(Date);
        } else {
          h.runs.push({
            id: 'old-advice',
            dagIssueId: 'A',
            role: 'issue_advisor',
            cliInvocationId: 'old',
            consumedAt: null,
          });
        }
        expect((await h.escalate()).status).toBe('waiting');
        expect(h.enqueued).toHaveLength(1);
        expect(h.enqueued[0]!.invocationId).not.toBe('old');
        expect(h.rows[0]!.advisorInvocations).toBe(0);
        expect(h.plan.replannerInvocations).toBe(0);
      },
    );
  }
}

for (const policy of [undefined, 'fail-step']) {
  it.each(['reviewer', 'issue_advisor', 'replanner'])(
    `F2 default equivalence: missing %s under ${policy}`,
    async (role) => {
      const h = fixture([issue('A', role === 'reviewer' ? {} : failure)], true);
      h.stepDef.dagExecute.failurePolicy = policy as string;
      if (role === 'replanner') h.rows[0]!.lastAdvisorAction = 'ESCALATE_TO_REPLAN';
      // The selected role is absent; the next role remains available.
      vi.mocked(resolveTaskDispatch).mockResolvedValueOnce({
        mode: 'skip',
        reason: 'disabled',
      } as never);
      const result = await h.run();
      expect(result.resolved).toBe(false);
      expect(h.rows[0]!.resolution).toBe('failed_unrecoverable');
      expect(h.rows[0]!.concerns).toBe('');
      expect(h.checkpoints).toEqual([]);
      if (role === 'replanner') {
        expect(h.step.status).toBe('failed');
        expect(h.step.errorMessage).toBe(
          'DAG escalation aborted at level 0: no replanner provider available (A)',
        );
        expect(h.enqueued).toEqual([]);
      } else {
        expect(h.step.status).toBe('waiting_cli');
        expect(h.enqueued).toHaveLength(1);
        expect(h.plan.replannerInvocationId !== null).toBe(role === 'issue_advisor');
      }
    },
  );
}

for (const policy of [undefined, 'fail-step', 'record-and-continue']) {
  for (const role of ['advisor', 'replanner']) {
    it.each([
      { exitCode: 1, errorMessage: 'permission denied' },
      { exitCode: 137, errorMessage: null },
      { exitCode: 143, errorMessage: 'CLI process exceeded its time budget' },
      { exitCode: null, errorMessage: 'orphaned by a worker restart' },
    ])(`F3 auxiliary fallback: ${role} under ${policy}: %j`, async (signal) => {
      const h = fixture([issue('A', failure)], true);
      h.stepDef.dagExecute.failurePolicy = policy as string;
      h.invocations.push({ id: 'aux', startedAt: new Date(), endedAt: new Date(), ...signal });
      if (role === 'replanner') h.plan.replannerInvocationId = 'aux';
      else
        h.runs.push({
          id: 'advice',
          dagIssueId: 'A',
          role: 'issue_advisor',
          cliInvocationId: 'aux',
          consumedAt: null,
        });
      if (policy === 'record-and-continue') {
        await expect(h.escalate()).rejects.toThrow(/DAG required agent/);
        expect(h.enqueued).toEqual([]);
        expect(h.plan.replannerInvocations).toBe(0);
      } else if (role === 'advisor') {
        expect((await h.escalate()).status).toBe('waiting');
        expect(h.rows[0]!.lastAdvisorAction).toBe('ESCALATE_TO_REPLAN');
        expect(h.rows[0]!.advisorInvocations).toBe(1);
        expect(h.plan.replannerInvocationId).not.toBeNull();
        expect(h.enqueued).toHaveLength(1);
      } else {
        const result = await h.escalate();
        expect(result.status).toBe('aborted');
        expect(result.error).toBe('DAG aborted by replanner at level 0: A');
        expect(h.step.status).toBe('failed');
        expect(h.plan.replannerInvocations).toBe(1);
        expect(h.plan.replannerInvocationId).toBeNull();
        expect(h.enqueued).toEqual([]);
      }
      expect(h.rows[0]!.concerns).toBe('');
      expect(h.checkpoints).toEqual([]);
    });
  }
}

it.each([undefined, 'fail-step'])(
  'F4 default equivalence: refused advisor escalates under %s',
  async (policy) => {
    const h = fixture([issue('A', failure)], true);
    h.stepDef.dagExecute.failurePolicy = policy as string;
    h.invocations.push({
      id: 'refused',
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 1,
      errorMessage: PROVIDER_FATAL_HEADLINES.content_filter,
    });
    h.runs.push({
      id: 'advice',
      dagIssueId: 'A',
      role: 'issue_advisor',
      cliInvocationId: 'refused',
      consumedAt: null,
    });
    expect((await h.run()).resolved).toBe(false);
    expect(h.step.status).toBe('waiting_cli');
    expect(h.rows[0]!.lastAdvisorAction).toBe('ESCALATE_TO_REPLAN');
    expect(h.rows[0]!.errorMessage).toBeNull();
    expect(h.rows[0]!.advisorInvocations).toBe(1);
    expect(h.plan.replannerInvocationId).not.toBeNull();
    expect(h.enqueued).toHaveLength(1);
  },
);

it('F4 re-dispatches a superseded refused advisor under opt-in', async () => {
  const h = fixture([issue('A', failure)], true);
  h.invocations.push({
    id: 'refused',
    startedAt: new Date(),
    endedAt: new Date(),
    supersededAt: new Date(),
    exitCode: 1,
    errorMessage: PROVIDER_FATAL_HEADLINES.content_filter,
  });
  h.runs.push({
    id: 'advice',
    dagIssueId: 'A',
    role: 'issue_advisor',
    cliInvocationId: 'refused',
    consumedAt: null,
  });
  expect((await h.escalate()).status).toBe('waiting');
  expect(h.rows[0]!.advisorInvocations).toBe(0);
  expect(h.rows[0]!.errorMessage).toBeNull();
  expect(h.enqueued).toHaveLength(1);
  expect(h.plan.replannerInvocationId).toBeNull();
});

it.each([
  ['failed', { ...failure, concerns: DAG_FINAL_FAILURE_MARKER }],
  ['refused', { ...failure, errorMessage: PROVIDER_FATAL_HEADLINES.content_filter }],
  ['blocked', { ...failure, concerns: `${DAG_BLOCKED_BY_MARKER}["X"]` }],
  ['skipped', { resolution: 'skipped' }],
  ['no-change', { concerns: DAG_NO_CHANGE_MARKER, resolution: 'approved' }],
  ['nested split', { ...failure, concerns: DAG_FINAL_FAILURE_MARKER }],
])('F6 blocks split-parent dependents when a child is %s', async (kind, childPatch) => {
  const h = fixture(
    [
      issue('A', { id: 'parent-id', ...failure, resolution: 'split' }),
      issue('A-S1', {
        id: 'child-id',
        parentIssueId: 'parent-id',
        ...(childPatch as Row),
        ...(kind === 'nested split' ? { resolution: 'split', concerns: '' } : {}),
      }),
      ...(kind === 'nested split'
        ? [
            issue('A-S1-S1', {
              parentIssueId: 'child-id',
              ...failure,
              concerns: DAG_FINAL_FAILURE_MARKER,
            }),
          ]
        : []),
      issue('A-S2', {
        parentIssueId: 'parent-id',
        resolution: 'approved',
        mergeStatus: 'clean',
        mergedAt: new Date(),
      }),
      issue('B', {
        level: 1,
        outcome: 'pending',
        worktreePath: null,
        branchName: null,
        dependsOn: ['A'],
      }),
      issue('C', {
        level: 2,
        outcome: 'pending',
        worktreePath: null,
        branchName: null,
        dependsOn: ['B'],
      }),
      issue('D', { level: 1, resolution: 'approved' }),
    ],
    true,
  );
  h.levels[0].checkpointedAt = new Date();
  expect((await h.run()).resolved).toBe(true);
  expect(
    h.rows.filter((i) => ['B', 'C'].includes(i.issueKey)).every((i) => issueBlocked(i as never)),
  ).toBe(true);
  expect(h.rows.find((i) => i.issueKey === 'B')!.concerns).toBe(`${DAG_BLOCKED_BY_MARKER}["A"]`);
  expect(h.rows[0]!.resolution).toBe('split');
  expect(h.enqueued).toEqual([]);
  expect(
    vi
      .mocked(gitRun)
      .mock.calls.some(([, args]) => args.includes('add') && args.includes('worktree')),
  ).toBe(false);
  expect(vi.mocked(openMerge).mock.calls.map((c) => c[1])).toEqual(['refs/heads/feature--D']);
});

it('F6 keeps a split parent available when all children merged', async () => {
  const h = fixture(
    [
      issue('A', { id: 'parent-id', ...failure, resolution: 'split' }),
      issue('A-S1', {
        parentIssueId: 'parent-id',
        resolution: 'approved',
        mergeStatus: 'clean',
        mergedAt: new Date(),
      }),
      issue('B', { level: 1, outcome: 'pending', dependsOn: ['A'] }),
    ],
    true,
  );
  h.levels[0].checkpointedAt = new Date();
  expect((await h.run()).resolved).toBe(false);
  expect(h.rows[2]!.outcome).toBe('running');
  expect(issueBlocked(h.rows[2] as never)).toBe(false);
  expect(h.enqueued).toHaveLength(1);
});

it('F7 counts split parents separately from their delivered and failed children', async () => {
  const h = fixture([
    issue('A', { ...failure, resolution: 'split' }),
    issue('A-S1', { ...failure, resolution: 'split', parentIssueId: 'A' }),
    issue('A-S1-S1', { ...failure, parentIssueId: 'A-S1', concerns: DAG_FINAL_FAILURE_MARKER }),
    issue('A-S2', { parentIssueId: 'A', mergeStatus: 'clean', mergedAt: new Date() }),
    issue('D', { mergeStatus: 'resolved', mergedAt: new Date() }),
  ]);
  const counts = await loadDagOutcomeCounts(h.db, 'task');
  expect(counts).toEqual({
    total: 5,
    split: 2,
    merged: 2,
    failed: 1,
    refused: 0,
    dispatchRefused: 0,
    blocked: 0,
    noChange: 0,
    skipped: 0,
    unconfirmed: 0,
  });
  expect(
    Object.entries(counts)
      .filter(([key]) => key !== 'total')
      .reduce((sum, [, count]) => sum + count, 0),
  ).toBe(counts.total);
});

for (const policy of [undefined, 'fail-step', 'record-and-continue']) {
  it.each([
    { parsedOutput: null, rawOutput: 'no structured reply' },
    { parsedOutput: { action: 'UNKNOWN' }, rawOutput: null },
    { parsedOutput: {}, rawOutput: null },
  ])(`F9 malformed replanner under ${policy}: %j`, async (output) => {
    const h = fixture([issue('A', { ...failure, lastAdvisorAction: 'ESCALATE_TO_REPLAN' })], true);
    h.stepDef.dagExecute.failurePolicy = policy as string;
    h.plan.replannerInvocationId = 'malformed';
    h.invocations.push({
      id: 'malformed',
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 0,
      errorMessage: null,
      ...output,
    });
    if (policy === 'record-and-continue') {
      await expect(h.escalate()).rejects.toThrow(/replanner.*no valid structured decision/i);
      expect(h.plan.replannerInvocationId).toBe('malformed');
      expect(h.plan.replannerInvocations).toBe(0);
      expect(h.invocations[0]!.consumedAt).toBeUndefined();
      expect(h.rows[0]!.concerns).toBe('');
      // A user Retry can replace this hard-faulted run using the free-slot path.
      h.invocations[0]!.supersededAt = new Date();
      expect((await h.escalate()).status).toBe('reloop');
      expect((await h.escalate()).status).toBe('waiting');
      expect(h.enqueued).toHaveLength(1);
    } else {
      const result = await h.escalate();
      expect(result.status).toBe('aborted');
      expect(result.error).toBe('DAG aborted by replanner at level 0: A');
      expect(h.plan.replannerInvocations).toBe(1);
    }
    expect(h.checkpoints).toEqual([]);
  });
}

it('F9 keeps explicit structured ABORT recordable even with fallback-like reasoning', async () => {
  const h = fixture([issue('A', failure)], true);
  h.plan.replannerInvocationId = 'decline';
  h.invocations.push({
    id: 'decline',
    startedAt: new Date(),
    endedAt: new Date(),
    exitCode: 0,
    parsedOutput: {
      action: 'ABORT',
      reasoning: 'replanner returned no valid structured decision',
      skip_downstream: [],
      new_levels: [],
    },
  });
  expect((await h.run()).resolved).toBe(true);
  expect(h.rows[0]!.concerns).toContain(DAG_FINAL_FAILURE_MARKER);
  expect(h.plan.replannerInvocations).toBe(1);
});

for (const policy of [undefined, 'fail-step', 'record-and-continue']) {
  it.each([
    { parsedOutput: null, rawOutput: 'no structured reply' },
    { parsedOutput: { action: 'UNKNOWN' }, rawOutput: null },
  ])(`F9 malformed advisor under ${policy}: %j`, async (output) => {
    const h = fixture([issue('A', failure)], true);
    h.stepDef.dagExecute.failurePolicy = policy as string;
    h.invocations.push({
      id: 'malformed-advisor',
      startedAt: new Date(),
      endedAt: new Date(),
      exitCode: 0,
      errorMessage: null,
      ...output,
    });
    h.runs.push({
      id: 'advice',
      dagIssueId: 'A',
      role: 'issue_advisor',
      cliInvocationId: 'malformed-advisor',
      consumedAt: null,
    });
    if (policy === 'record-and-continue') {
      await expect(h.escalate()).rejects.toThrow(/advisor.*no valid structured decision/i);
      expect(h.runs[0]!.consumedAt).toBeNull();
      expect(h.rows[0]!.advisorInvocations).toBe(0);
      expect(h.enqueued).toEqual([]);
    } else {
      expect((await h.escalate()).status).toBe('waiting');
      expect(h.rows[0]!.lastAdvisorAction).toBe('ESCALATE_TO_REPLAN');
      expect(h.rows[0]!.advisorInvocations).toBe(1);
      expect(h.plan.replannerInvocationId).not.toBeNull();
    }
    expect(h.rows[0]!.concerns).toBe('');
    expect(h.checkpoints).toEqual([]);
  });
}

for (const role of ['reviewer', 'coder'] as const) {
  it.each([
    { exitCode: 1, errorMessage: 'permission denied' },
    { exitCode: 1, errorMessage: PROVIDER_FATAL_HEADLINES.server_error },
    { exitCode: 137, errorMessage: null },
    { exitCode: 143, errorMessage: 'CLI process exceeded its time budget' },
    { exitCode: null, errorMessage: 'orphaned by a worker restart' },
  ])(`DAGP-1 opt-in ${role} stops before consuming a hard fault: %j`, async (signal) => {
    const h = fixture([issue('A')], true);
    const run = { id: 'review-run', role, consumedAt: null };
    h.runs.push(run);
    const inv = { id: 'fault', startedAt: new Date(), endedAt: new Date(), ...signal };
    await expect(
      ingestReviewRun(
        {
          db: h.db,
          current: h.step,
          level: h.levels[0],
          stepDef: h.stepDef,
          specView: { text: '', condensed: false },
        } as never,
        h.rows[0] as never,
        run as never,
        inv as never,
      ),
    ).rejects.toThrow(/DAG required agent/);
    expect(run.consumedAt).toBeNull();
    expect(h.rows[0]!.resolution).toBeNull();
    expect(h.enqueued).toEqual([]);
  });

  it.each(['superseded', 'never-started', 'truncated'])(
    `DAGP-1 opt-in ${role} preserves free %s redispatch`,
    async (kind) => {
      const h = fixture([issue('A')], true);
      const run = { id: 'review-run', role, consumedAt: null };
      h.runs.push(run);
      const inv = {
        id: 'old',
        startedAt: kind === 'never-started' ? null : new Date(),
        endedAt: new Date(),
        exitCode: 137,
        supersededAt: kind === 'superseded' ? new Date() : null,
        errorMessage: kind === 'truncated' ? OUTPUT_TRUNCATION_HEADLINE : null,
        truncationRetry: false,
      };
      await ingestReviewRun(
        {
          db: h.db,
          current: h.step,
          level: h.levels[0],
          stepDef: h.stepDef,
          specView: { text: '', condensed: false },
          params: h.params,
          providers: [],
          deps: h.params.deps,
          taskId: 'task',
          attachmentsNotice: '',
        } as never,
        h.rows[0] as never,
        run as never,
        inv as never,
      );
      expect(h.enqueued).toHaveLength(1);
      expect(h.rows[0]!.reviewInfraRetries).toBe(0);
      expect(h.rows[0]!.resolution).toBeNull();
      if (kind === 'truncated') expect(h.invocations[0]!.truncationRetry).toBe(true);
    },
  );
}

function auxiliaryHarness(role: 'issue_advisor' | 'replanner' | 'reviewer' | 'coder') {
  const h = fixture([issue('A', role === 'reviewer' || role === 'coder' ? {} : failure)], true);
  const args = () => ({
    db: h.db,
    current: h.step,
    plan: { ...h.plan },
    level: h.levels[0],
    stepDef: h.stepDef,
    specView: { text: '', condensed: false },
    params: h.params,
    providers: [],
    deps: h.params.deps,
    taskId: 'task',
    attachmentsNotice: '',
    issues: h.rows,
  });
  const fold = (inv: Row) => {
    const run = { id: `run-${inv.id}`, dagIssueId: 'A', role, consumedAt: null };
    h.runs.push(run);
    h.invocations.push(inv);
    if (role === 'replanner') {
      h.plan.replannerInvocationId = inv.id;
      return h.escalate();
    }
    return (role === 'issue_advisor' ? ingestAdvisor : ingestReviewRun)(
      args() as never,
      h.rows[0] as never,
      run as never,
      inv as never,
    );
  };
  return { ...h, fold, args };
}
const auxiliaryFault = (id: string, patch: Row = {}): Row => ({
  id,
  cliProviderId: 'provider',
  startedAt: new Date(),
  endedAt: new Date(),
  exitCode: 1,
  errorMessage: 'permission denied',
  ...patch,
});

for (const role of ['issue_advisor', 'replanner', 'reviewer', 'coder'] as const) {
  it(`DGL-6 ${role} preserves persistent MCP interruption details without counting faults`, async () => {
    const h = auxiliaryHarness(role);
    const errorMessage = 'MCP server failed to start: catalog connection refused';
    for (const id of ['mcp-first', 'mcp-second', 'mcp-third']) {
      await expect(h.fold(auxiliaryFault(id, { errorMessage }))).rejects.toThrow(errorMessage);
      expect(h.runs.at(-1)!.consumedAt).toBeNull();
      expect(h.invocations.at(-1)!.consumedAt).toBeUndefined();
    }
    expect(h.plan.escalationLog ?? []).toEqual([]);
    expect(h.rows[0]!.advisorInvocations).toBe(0);
    expect(h.plan.replannerInvocations).toBe(0);
    expect(h.rows[0]!.reviewInfraRetries).toBe(0);
    expect(h.rows[0]!.infraRetries).toBe(0);
    expect(h.enqueued).toEqual([]);
  });
}

for (const policy of ['fail-step', 'record-and-continue'] as const) {
  it.each(['no-verdict', 'stalled'])(
    `DGL-5 ${policy} does not prepare a reviewer when no dispatch is due: %s`,
    async (kind) => {
      const h = auxiliaryHarness('reviewer');
      h.stepDef.dagExecute.failurePolicy = policy;
      vi.mocked(resolveTaskDispatch).mockResolvedValue({
        mode: 'skip',
        reason: 'disabled',
      } as never);
      const measure = vi
        .spyOn(implementationChanges, 'collectChangeSet')
        .mockResolvedValue(null as never);
      try {
        if (kind === 'stalled') {
          h.rows[0]!.reviewInfraRetries = 2;
          h.runs.push({ id: 'stalled', dagIssueId: 'A', role: 'reviewer', consumedAt: new Date() });
          await resolveReviewPhase(h.args() as never);
        } else {
          await h.fold(
            auxiliaryFault('no-verdict', {
              exitCode: 0,
              errorMessage: null,
              rawOutput: 'not a verdict',
            }),
          );
        }
        expect(h.rows[0]!.resolution).toBe('failed_unrecoverable');
        expect(h.rows[0]!.errorMessage).toContain(
          kind === 'stalled' ? 'review stalled' : 'no valid reviewer verdict',
        );
        expect(resolveTaskDispatch).not.toHaveBeenCalled();
        expect(measure).not.toHaveBeenCalled();
        expect(h.enqueued).toEqual([]);
      } finally {
        measure.mockRestore();
      }
    },
  );

  it.each(['free', 'truncated', 'stalled'])(
    `DGL-5 ${policy} measures and prepares a reviewer dispatch once: %s`,
    async (kind) => {
      const h = auxiliaryHarness('reviewer');
      h.stepDef.dagExecute.failurePolicy = policy;
      const measure = vi
        .spyOn(implementationChanges, 'collectChangeSet')
        .mockResolvedValue(null as never);
      try {
        if (kind === 'stalled') {
          h.runs.push({ id: 'stalled', dagIssueId: 'A', role: 'reviewer', consumedAt: new Date() });
          await resolveReviewPhase(h.args() as never);
        } else {
          await h.fold(
            auxiliaryFault('retry', {
              exitCode: 137,
              errorMessage: kind === 'truncated' ? OUTPUT_TRUNCATION_HEADLINE : null,
              supersededAt: kind === 'free' ? new Date() : null,
            }),
          );
        }
        expect(measure).toHaveBeenCalledTimes(1);
        expect(resolveTaskDispatch).toHaveBeenCalledTimes(1);
        expect(h.enqueued).toHaveLength(1);
      } finally {
        measure.mockRestore();
      }
    },
  );
}

it.each(['free', 'truncated', 'stalled'])(
  'DGL-5 a required reviewer provider remains a hard retryable fault: %s',
  async (kind) => {
    const h = auxiliaryHarness('reviewer');
    vi.mocked(resolveTaskDispatch).mockResolvedValue({ mode: 'skip', reason: 'disabled' } as never);
    let fold;
    if (kind === 'stalled') {
      h.runs.push({ id: 'stalled', dagIssueId: 'A', role: 'reviewer', consumedAt: new Date() });
      fold = () => resolveReviewPhase(h.args() as never);
    } else {
      fold = () =>
        h.fold(
          auxiliaryFault('retry', {
            exitCode: 137,
            errorMessage: kind === 'truncated' ? OUTPUT_TRUNCATION_HEADLINE : null,
            supersededAt: kind === 'free' ? new Date() : null,
          }),
        );
    }
    const consumedAt = h.runs[0]?.consumedAt;
    await expect(fold()).rejects.toThrow(
      /no cli provider available for required DAG reviewer: disabled/,
    );
    expect(h.runs[0]!.consumedAt).toEqual(kind === 'stalled' ? consumedAt : null);
    expect(h.rows[0]!.reviewInfraRetries).toBe(0);
    expect(h.rows[0]!.resolution).toBeNull();
    expect(h.plan.escalationLog ?? []).toEqual([]);
    expect(h.enqueued).toEqual([]);
  },
);

for (const role of ['issue_advisor', 'replanner', 'reviewer', 'coder'] as const) {
  it(`DGL-4 ${role} rejects a truncated structured result followed by a kill`, async () => {
    const h = auxiliaryHarness(role);
    const output =
      role === 'issue_advisor'
        ? { action: 'ESCALATE_TO_REPLAN', reasoning: 'needs planning' }
        : role === 'replanner'
          ? { action: 'CONTINUE', reasoning: 'proceed' }
          : role === 'reviewer'
            ? { verdict: 'approve', criteria_results: [], issues: [] }
            : { issue_id: 'A', outcome: 'completed', files_modified: ['a.ts'] };
    // The closing object bracket was never printed. Do not repair a killed partial reply.
    const inv = auxiliaryFault('partial-then-kill', {
      exitCode: 137,
      errorMessage: null,
      parsedOutput: null,
      rawOutput: '```json\n' + JSON.stringify(output).slice(0, -1),
    });
    const streak = {
      kind: 'dag_auxiliary_faults',
      role,
      level: 0,
      providerId: 'provider',
      invocationId: 'earlier-fault',
      count: 1,
    };
    h.plan.escalationLog = [streak];
    await expect(h.fold(inv)).rejects.toThrow(/interrupted.*Retry to recover/);
    expect(h.runs[0]!.consumedAt).toBeNull();
    expect(inv.consumedAt).toBeUndefined();
    expect(h.plan.escalationLog).toEqual([streak]);
    expect(h.rows[0]!.advisorInvocations).toBe(0);
    expect(h.plan.replannerInvocations).toBe(0);
    expect(h.rows[0]!.resolution).toBe(
      role === 'issue_advisor' || role === 'replanner' ? 'failed_unrecoverable' : null,
    );
    expect(h.enqueued).toEqual([]);
    expect(h.checkpoints).toEqual([]);
  });
}

it('DGL-4 section C also rejects a truncated fix-coder result followed by a kill', async () => {
  const h = fixture([issue('A', { outcome: 'running', cliInvocationId: 'fix' })], true);
  h.invocations.push(
    auxiliaryFault('fix', {
      exitCode: 137,
      errorMessage: null,
      parsedOutput: null,
      rawOutput: '```json\n{"issue_id":"A","outcome":"completed","files_modified":[',
    }),
  );
  h.runs.push({
    id: 'fix-run',
    dagIssueId: 'A',
    role: 'coder',
    cliInvocationId: 'fix',
    consumedAt: null,
  });
  await expect(h.run()).rejects.toThrow(/interrupted.*Retry to recover/);
  expect(h.rows[0]!.outcome).toBe('running');
  expect(h.invocations[0]!.consumedAt).toBeUndefined();
  expect(h.plan.escalationLog ?? []).toEqual([]);
  expect(h.enqueued).toEqual([]);
});

for (const role of ['issue_advisor', 'replanner', 'reviewer', 'coder'] as const) {
  it.each([false, true])(
    `DGL-3 ${role} content refusal neither counts nor clears (prior fault: %s)`,
    async (priorFault) => {
      const h = auxiliaryHarness(role);
      if (priorFault) await expect(h.fold(auxiliaryFault('first'))).rejects.toThrow(/DAG required/);
      const streak = structuredClone(h.plan.escalationLog ?? []);
      await h.fold(
        auxiliaryFault('refusal', { errorMessage: PROVIDER_FATAL_HEADLINES.content_filter }),
      );
      expect(h.plan.escalationLog ?? []).toEqual(streak);
      expect(h.rows[0]!.resolution).toBe('failed_unrecoverable');
      expect(h.enqueued).toEqual([]);
      // A later fault must extend the old streak, rather than start over after a refusal.
      await expect(h.fold(auxiliaryFault('after-refusal'))).rejects.toThrow(
        priorFault ? /switch the step's CLI/ : /DAG required agent failed/,
      );
      expect(h.plan.escalationLog).toEqual([
        expect.objectContaining({ role, count: priorFault ? 2 : 1 }),
      ]);
    },
  );

  const faults =
    role === 'issue_advisor' || role === 'replanner'
      ? ['environment', 'timeout', 'malformed']
      : ['environment', 'timeout'];
  it.each(faults)(`DAGP-2 ${role} bounds consecutive %s faults across Retry`, async (fault) => {
    const h = auxiliaryHarness(role);
    const signal =
      fault === 'malformed'
        ? { exitCode: 0, errorMessage: null, rawOutput: 'bad decision' }
        : fault === 'timeout'
          ? { exitCode: 137, errorMessage: 'CLI process exceeded its time budget' }
          : {};
    const first = auxiliaryFault('first', signal);
    await expect(h.fold(first)).rejects.toThrow(/DAG required/);
    // Redelivery of this invocation must not spend the second fault.
    await expect(h.fold(first)).rejects.toThrow(/DAG required/);
    expect(h.plan.escalationLog).toEqual([expect.objectContaining({ role, level: 0, count: 1 })]);
    // Retry supersedes old invocations, but preserves the plan log (unlike issue budgets).
    first.supersededAt = new Date();
    await expect(h.fold(auxiliaryFault('second', signal))).rejects.toThrow(
      /switch the step's CLI/i,
    );
    expect(h.plan.escalationLog).toEqual([expect.objectContaining({ role, level: 0, count: 2 })]);
    expect(h.rows[0]!.advisorInvocations).toBe(0);
    expect(h.plan.replannerInvocations).toBe(0);
    expect(h.checkpoints).toEqual([]);
    expect(h.enqueued).toEqual([]);
  });

  it(`DAGP-2 ${role} does not charge provider outages`, async () => {
    const h = auxiliaryHarness(role);
    for (const id of ['outage-1', 'outage-2', 'outage-3']) {
      await expect(
        h.fold(auxiliaryFault(id, { errorMessage: PROVIDER_FATAL_HEADLINES.server_error })),
      ).rejects.toThrow(/DAG required agent failed/);
    }
    expect(h.plan.escalationLog ?? []).toEqual([]);
  });
}

it('DGL-1 a refused replanner consumes its invocation before writing issues, matching Retry', async () => {
  const h = auxiliaryHarness('replanner');
  await h.fold(
    auxiliaryFault('refused', { errorMessage: PROVIDER_FATAL_HEADLINES.content_filter }),
  );
  const invocationWrite = h.operations.findIndex(
    (o) => o.kind === 'write' && o.table === schema.cliInvocations,
  );
  const issueWrite = h.operations.findIndex(
    (o) => o.kind === 'write' && o.table === schema.taskDagIssues,
  );
  expect(invocationWrite).toBeGreaterThanOrEqual(0);
  expect(issueWrite).toBeGreaterThan(invocationWrite);
});

it('DAGP-2 a refused replanner records affected issues and never resends', async () => {
  const h = auxiliaryHarness('replanner');
  h.rows.push(issue('D', { resolution: 'approved' }));
  expect(
    await h.fold(
      auxiliaryFault('refused', { errorMessage: PROVIDER_FATAL_HEADLINES.content_filter }),
    ),
  ).toMatchObject({ status: 'ok' });
  expect(h.plan.replannerInvocationId).toBeNull();
  expect(h.invocations[0]!.consumedAt).toBeInstanceOf(Date);
  expect(h.rows[0]!.errorMessage).toBe(PROVIDER_FATAL_HEADLINES.content_filter);
  expect(h.rows[1]!.errorMessage).toBeNull();
  expect((await h.run()).resolved).toBe(true);
  expect((await h.run()).resolved).toBe(true);
  expect(h.enqueued).toEqual([]);
  expect((await loadDagOutcomeCounts(h.db, 'task')).refused).toBe(1);
});

for (const role of ['issue_advisor', 'replanner', 'reviewer', 'coder'] as const) {
  it(`DAGP-2 ${role} clears its streak after a valid reply`, async () => {
    const h = auxiliaryHarness(role);
    await expect(h.fold(auxiliaryFault('first'))).rejects.toThrow(/DAG required/);
    const parsedOutput =
      role === 'issue_advisor'
        ? { action: 'ESCALATE_TO_REPLAN', reasoning: 'needs planning' }
        : role === 'replanner'
          ? { action: 'CONTINUE', reasoning: 'proceed' }
          : role === 'reviewer'
            ? { verdict: 'approve', criteria_results: [], issues: [] }
            : { issue_id: 'A', outcome: 'completed', files_modified: ['a.ts'] };
    await h.fold(auxiliaryFault('valid', { exitCode: 0, errorMessage: null, parsedOutput }));
    expect(h.plan.escalationLog).toEqual([]);
    await expect(h.fold(auxiliaryFault('after-success'))).rejects.toThrow(/DAG required/);
    expect(h.plan.escalationLog).toEqual([expect.objectContaining({ role, count: 1 })]);
  });

  it(`DAGP-2 ${role} blocks the same CLI at its bound and permits a different CLI`, async () => {
    const h = auxiliaryHarness(role);
    await expect(h.fold(auxiliaryFault('first'))).rejects.toThrow(/DAG required/);
    await expect(h.fold(auxiliaryFault('second'))).rejects.toThrow(/switch the step's CLI/);
    // Simulate Retry's removal/superseding of the old runs, retaining the plan log.
    h.runs.splice(0);
    h.plan.replannerInvocationId = null;
    const spawn = () => {
      if (role === 'coder') {
        h.rows[0]!.stuckCount = 0;
        return ingestReviewRun(
          h.args() as never,
          h.rows[0] as never,
          { id: 'review-to-fix', role: 'reviewer' } as never,
          auxiliaryFault('review-to-fix', {
            exitCode: 0,
            errorMessage: null,
            parsedOutput: {
              verdict: 'fix_required',
              criteria_results: [],
              issues: [{ severity: 'high', file: 'a.ts', description: 'fix the stale cache' }],
            },
          }) as never,
        );
      }
      if (role === 'replanner') h.rows[0]!.lastAdvisorAction = 'ESCALATE_TO_REPLAN';
      return role === 'reviewer' ? h.run() : h.escalate();
    };
    await expect(spawn()).rejects.toThrow(/switch the step's CLI/);
    expect(h.enqueued).toEqual([]);
    vi.mocked(resolveTaskDispatch).mockResolvedValue({
      mode: 'cli',
      providerId: 'replacement',
      invocation: { kind: 'cli', spec: {} },
    } as never);
    // Retry resets the issue's review state too.
    h.rows[0]!.resolution = role === 'reviewer' || role === 'coder' ? null : 'failed_unrecoverable';
    await spawn();
    expect(h.enqueued).toHaveLength(1);
    // The new provider gets its own fault streak rather than inheriting the old bound.
    await expect(
      h.fold(auxiliaryFault('replacement-fault', { cliProviderId: 'replacement' })),
    ).rejects.toThrow(/DAG required agent failed/);
    expect(h.plan.escalationLog).toEqual([
      expect.objectContaining({ role, count: 1, providerId: 'replacement' }),
    ]);
  });
}

it('DAGP-2 fault streak writes roll back after ownership is lost', async () => {
  const h = auxiliaryHarness('issue_advisor');
  h.step.status = 'pending';
  await expect(h.fold(auxiliaryFault('lost'))).rejects.toThrow(StepSupersededError);
  expect(h.plan.escalationLog ?? []).toEqual([]);
});

it.each([
  { exitCode: 1, errorMessage: 'permission denied' },
  { exitCode: 137, errorMessage: null },
  { exitCode: 143, errorMessage: 'CLI process exceeded its time budget' },
])(
  'DAGP-2 an advisor-started fix coder is checked before section C redispatch: %j',
  async (signal) => {
    const h = fixture([issue('A', { outcome: 'running', cliInvocationId: 'fix' })], true);
    h.invocations.push(auxiliaryFault('fix', signal));
    h.runs.push({
      id: 'fix-run',
      dagIssueId: 'A',
      role: 'coder',
      cliInvocationId: 'fix',
      consumedAt: null,
    });
    await expect(h.run()).rejects.toThrow(/DAG required agent/);
    expect(h.invocations[0]!.consumedAt).toBeUndefined();
    expect(h.rows[0]!.outcome).toBe('running');
    expect(h.enqueued).toEqual([]);
    expect(h.plan.escalationLog ?? []).toEqual(
      signal.exitCode === 137 ? [] : [expect.objectContaining({ role: 'coder', count: 1 })],
    );
  },
);

for (const role of ['issue_advisor', 'replanner', 'reviewer', 'coder'] as const) {
  it.each([
    {
      exitCode: null,
      errorMessage: 'CLI invocation orphaned by a worker restart (worker exited mid-run)',
    },
    { exitCode: 137, errorMessage: null },
    { exitCode: 143, errorMessage: 'cancelled' },
  ])(`DAGP-F1 ${role} interruptions never increment or block dispatch: %j`, async (signal) => {
    const h = auxiliaryHarness(role);
    for (const id of ['first', 'second', 'third']) {
      await expect(h.fold(auxiliaryFault(id, signal))).rejects.toThrow(
        /interrupted.*Retry to recover/,
      );
    }
    expect(h.plan.escalationLog ?? []).toEqual([]);
    expect(h.rows[0]!.reviewInfraRetries).toBe(0);
    expect(h.rows[0]!.infraRetries).toBe(0);
    expect(h.enqueued).toEqual([]);
    // Retry supersedes old invocations. Re-entry must still be able to dispatch this CLI.
    for (const inv of h.invocations) inv.supersededAt = new Date();
    if (role === 'reviewer') {
      h.runs.splice(0); // A fresh review; retained-run Retry is exercised separately under F3.
      await h.run();
    } else if (role === 'coder') {
      await ingestReviewRun(
        h.args() as never,
        h.rows[0] as never,
        { id: 'review', role: 'reviewer' } as never,
        auxiliaryFault('review', {
          exitCode: 0,
          errorMessage: null,
          parsedOutput: {
            verdict: 'fix_required',
            criteria_results: [],
            issues: [{ severity: 'high', file: 'a.ts', description: 'repair cache' }],
          },
        }) as never,
      );
    } else {
      h.plan.replannerInvocationId = null;
      h.runs.splice(0);
      if (role === 'replanner') h.rows[0]!.lastAdvisorAction = 'ESCALATE_TO_REPLAN';
      await h.escalate();
    }
    expect(h.enqueued).toHaveLength(1);
  });
}

it.each(['CONTINUE', 'ABORT'])(
  'DAGP-F2 replanner %s locks its run, then the step, before writing issues',
  async (action) => {
    const h = auxiliaryHarness('replanner');
    await expect(h.fold(auxiliaryFault('first'))).rejects.toThrow(/DAG required/);
    h.operations.length = 0;
    await h.fold(
      auxiliaryFault('valid', {
        exitCode: 0,
        errorMessage: null,
        parsedOutput: { action, reasoning: 'proceed' },
      }),
    );
    const at = (kind: 'lock' | 'write', table: unknown) =>
      h.operations.flatMap((o, i) => (o.kind === kind && o.table === table ? [i] : []));
    // The order a Retry takes them: the run, the step, the DAG rows.
    const stepLock = at('lock', schema.taskSteps)[0]!;
    expect(at('lock', schema.cliInvocations)[0]).toBeLessThan(stepLock);
    const writes = at('write', schema.taskDagIssues);
    expect(writes.length).toBeGreaterThan(0);
    expect(Math.min(...writes)).toBeGreaterThan(stepLock);
    expect(h.plan.escalationLog).toEqual([]);
  },
);

it.each([false, true])(
  'DAGP-F3 blocked reviewer survives repeated Retry (consumed=%s)',
  async (consumed) => {
    const h = auxiliaryHarness('reviewer');
    await expect(
      h.fold(
        auxiliaryFault('first', {
          exitCode: 137,
          errorMessage: 'CLI process exceeded its time budget',
        }),
      ),
    ).rejects.toThrow(/DAG required/);
    await expect(
      h.fold(
        auxiliaryFault('second', {
          exitCode: 137,
          errorMessage: 'CLI process exceeded its time budget',
        }),
      ),
    ).rejects.toThrow(/switch the step's CLI/);
    // A real Retry retains unconsumed reviewer runs and supersedes their invocations.
    for (const inv of h.invocations) inv.supersededAt = new Date();
    // The fake select keeps insertion order; keep only the actual latest run for this scenario.
    h.runs.shift();
    h.runs[0]!.cliInvocationId = 'second';
    if (consumed) h.runs[0]!.consumedAt = new Date();
    const originalConsumedAt = h.runs[0]!.consumedAt;
    for (let retry = 0; retry < 4; retry++) {
      await expect(resolveReviewPhase(h.args() as never)).rejects.toThrow(/switch the step's CLI/);
      expect(h.runs[0]!.consumedAt).toEqual(originalConsumedAt);
      expect(h.rows[0]!.reviewInfraRetries).toBe(0);
      expect(h.rows[0]!.resolution).toBeNull();
      expect(h.rows[0]!.errorMessage).toBeNull();
    }
    expect(h.enqueued).toEqual([]);
    vi.mocked(resolveTaskDispatch).mockResolvedValue({
      mode: 'cli',
      providerId: 'replacement',
      invocation: { kind: 'cli', spec: {} },
    } as never);
    await resolveReviewPhase(h.args() as never);
    expect(h.enqueued).toHaveLength(1);
  },
);

for (const role of ['reviewer', 'coder'] as const) {
  it.each([
    { exitCode: 137, errorMessage: null },
    { exitCode: 143, errorMessage: 'CLI process exceeded its time budget' },
    { exitCode: 1, errorMessage: 'permission denied' },
  ])(`DAGP-F5 ${role} uses a valid result before process failure: %j`, async (signal) => {
    const h = auxiliaryHarness(role);
    const output =
      role === 'reviewer'
        ? { verdict: 'approve', criteria_results: [], issues: [] }
        : { issue_id: 'A', outcome: 'completed', files_modified: ['a.ts'] };
    await h.fold(
      auxiliaryFault('result-then-kill', {
        ...signal,
        rawOutput: '```json\n' + JSON.stringify(output) + '\n```',
      }),
    );
    expect(h.runs[0]!.consumedAt).toBeInstanceOf(Date);
    expect(h.plan.escalationLog ?? []).toEqual([]);
    if (role === 'reviewer') expect(h.rows[0]!.resolution).toBe('approved');
    else expect(h.enqueued).toHaveLength(1); // Re-review the fix, rather than reject its output.
  });
}

it('DGL-2 a content-refused section C fix coder records the host refusal note in its ledger', async () => {
  const h = fixture([issue('A', { outcome: 'running', cliInvocationId: 'fix' })], true);
  h.invocations.push(
    auxiliaryFault('fix', {
      errorMessage: PROVIDER_FATAL_HEADLINES.content_filter,
      parsedOutput: {
        issue_id: 'A',
        outcome: 'completed',
        concerns: 'Coder claims all is well',
        files_modified: ['a.ts'],
      },
    }),
  );
  h.runs.push({ id: 'fix-run', dagIssueId: 'A', role: 'coder', cliInvocationId: 'fix' });
  await h.run();
  expect(h.rows[0]!.outcome).toBe('failed_unrecoverable');
  expect(h.rows[0]!.errorMessage).toBe(PROVIDER_FATAL_HEADLINES.content_filter);
  expect(h.rows[0]!.concerns).toContain('coder was refused by the provider');
  expect(recordLedgerEntry).toHaveBeenCalledWith(
    h.db,
    'task',
    'step',
    expect.objectContaining({ text: expect.stringContaining('coder was refused by the provider') }),
  );
  expect(h.enqueued).toEqual([]);
});

for (const outcome of ['completed', 'failed_unrecoverable'] as const) {
  it.each([
    { exitCode: 137, errorMessage: null },
    { exitCode: 143, errorMessage: 'CLI process exceeded its time budget' },
  ])(
    `DAGP-F5 advisor-started fix coder uses its valid ${outcome} result in section C: %j`,
    async (signal) => {
      const h = fixture([issue('A', { outcome: 'running', cliInvocationId: 'fix' })], true);
      h.invocations.push(
        auxiliaryFault('fix', {
          ...signal,
          parsedOutput: { issue_id: 'A', outcome, files_modified: ['a.ts'] },
        }),
      );
      h.runs.push({
        id: 'fix-run',
        dagIssueId: 'A',
        role: 'coder',
        cliInvocationId: 'fix',
        consumedAt: null,
      });
      await h.run();
      expect(h.rows[0]!.outcome).toBe(outcome);
      expect(h.invocations[0]!.consumedAt).toBeInstanceOf(Date);
      expect(h.plan.escalationLog ?? []).toEqual([]);
      expect(h.rows[0]!.infraRetries).toBe(0);
      expect(h.step.cliTimeoutLearnedMs).toBeUndefined();
    },
  );
}

for (const outcome of ['completed', 'failed_unrecoverable'] as const) {
  it.each([false, true])(
    `DAGP-F8 section C clears the coder streak on a valid ${outcome} fix result (refused: %s)`,
    async (refused) => {
      const h = fixture([issue('A', { outcome: 'running', cliInvocationId: 'fix' })], true);
      const streak = {
        kind: 'dag_auxiliary_faults',
        role: 'coder',
        level: 0,
        providerId: 'provider',
        invocationId: 'earlier-fault',
        count: 1,
      };
      h.plan.escalationLog = [streak];
      h.invocations.push(
        auxiliaryFault('fix', {
          exitCode: refused ? 1 : 0,
          errorMessage: refused ? PROVIDER_FATAL_HEADLINES.content_filter : null,
          parsedOutput: { issue_id: 'A', outcome, files_modified: ['a.ts'] },
        }),
      );
      h.runs.push({
        id: 'fix-run',
        dagIssueId: 'A',
        role: 'coder',
        cliInvocationId: 'fix',
        consumedAt: null,
      });
      await h.run();
      // A refusal is no usable reply: it neither counts nor clears.
      expect(h.plan.escalationLog ?? []).toEqual(refused ? [streak] : []);
    },
  );
}

for (const role of ['reviewer', 'coder', 'issue_advisor', 'replanner'] as const) {
  it(`DAGP-F6 ${role} skips the streak transaction when no entry exists`, async () => {
    const h = auxiliaryHarness(role);
    // Another role's entry must survive, and must not make this clear take a lock.
    h.plan.escalationLog = [
      { kind: 'dag_auxiliary_faults', role: 'unrelated', level: 0, count: 1 },
    ];
    const transaction = vi.spyOn(h.db, 'transaction');
    const parsedOutput =
      role === 'reviewer'
        ? { verdict: 'approve', criteria_results: [], issues: [] }
        : role === 'coder'
          ? { issue_id: 'A', outcome: 'completed', files_modified: ['a.ts'] }
          : {
              action: role === 'replanner' ? 'CONTINUE' : 'ESCALATE_TO_REPLAN',
              reasoning: 'proceed',
            };
    await h.fold(auxiliaryFault('valid', { exitCode: 0, errorMessage: null, parsedOutput }));
    expect(
      h.operations.filter((o) => o.kind === 'lock' && o.table === schema.taskDagPlans),
    ).toEqual([]);
    expect(h.plan.escalationLog).toEqual([
      { kind: 'dag_auxiliary_faults', role: 'unrelated', level: 0, count: 1 },
    ]);
    if (role === 'replanner') expect(transaction).toHaveBeenCalledTimes(1); // Atomic decision only.
  });
}

for (const policy of ['fail-step', 'record-and-continue']) {
  it.each(['issue_advisor', 'replanner', 'coder'] as const)(
    `runner admission failure stops %s without free redispatch under ${policy}`,
    async (role) => {
      const h = auxiliaryHarness(role);
      h.stepDef.dagExecute.failurePolicy = policy;
      await expect(
        h.fold(
          auxiliaryFault('blocked', {
            startedAt: null,
            exitCode: -1,
            errorMessage: CLI_RUNNER_WAIT_HEADLINE,
          }),
        ),
      ).rejects.toThrow(CLI_RUNNER_WAIT_HEADLINE);
      expect(h.enqueued).toEqual([]);
      expect(h.plan.escalationLog ?? []).toEqual([]);
    },
  );
}

for (const policy of ['fail-step', 'record-and-continue']) {
  it.each([0, 1, 2])(
    `reviewer runner wait spends its own infrastructure budget under ${policy} at %i`,
    async (used) => {
      const h = auxiliaryHarness('reviewer');
      h.stepDef.dagExecute.failurePolicy = policy;
      h.rows[0]!.reviewInfraRetries = used;
      await h.fold(
        auxiliaryFault('blocked', {
          startedAt: null,
          exitCode: -1,
          errorMessage: CLI_RUNNER_WAIT_HEADLINE,
        }),
      );
      expect(h.rows[0]!.infraRetries).toBe(0);
      expect(h.rows[0]!.reviewInfraRetries).toBe(Math.min(used + 1, 2));
      expect(h.enqueued).toHaveLength(used < 2 ? 1 : 0);
      if (used === 2)
        expect(h.rows[0]).toMatchObject({
          resolution: 'failed_unrecoverable',
          errorMessage: expect.stringMatching(/^DAG_INFRA_EXHAUSTED: .*runtime/),
        });
      else expect(h.rows[0]!.resolution).toBeNull();
    },
  );
}

const dispatchRefusalMarker = 'DAG_HOST_DISPATCH_REFUSED:';
const unstarted = {
  outcome: 'pending',
  worktreePath: null,
  sandboxWorktreePath: null,
  branchName: null,
};
function refusalHook(h: ReturnType<typeof fixture>, hook: ReturnType<typeof vi.fn>) {
  Object.assign(h.stepDef.dagExecute, { refuseBeforeDispatch: hook });
}

it('R6 refuses all remaining levels atomically, preserves merged work and replays without the hook', async () => {
  const h = fixture([
    issue('A', { mergeStatus: 'clean', mergedAt: new Date() }),
    issue('B', { ...unstarted, level: 1 }),
    issue('C', { ...unstarted, level: 2, dependsOn: ['B'] }),
    issue('S', { ...unstarted, level: 2, resolution: 'skipped' }),
  ]);
  h.levels[0].checkpointedAt = new Date();
  const before = structuredClone(h.rows[0]);
  const hook = vi.fn().mockResolvedValue('Landing moved at /private/repo. ' + 'x'.repeat(3000));
  refusalHook(h, hook);
  expect((await h.run()).resolved).toBe(true);
  expect(hook).toHaveBeenCalledExactlyOnceWith(h.ctx, { level: 1, issueKeys: ['B'] });
  expect(h.rows[0]).toEqual(before);
  for (const row of h.rows.slice(1, 3)) {
    expect(row).toMatchObject({
      outcome: 'failed_unrecoverable',
      resolution: 'failed_unrecoverable',
      cliInvocationId: null,
      worktreePath: null,
      branchName: null,
    });
    expect(row.concerns).toMatch(/^DAG_HOST_DISPATCH_REFUSED:/);
    expect(row.concerns).not.toContain('/private/repo');
    expect(row.concerns.length).toBeLessThan(1100);
  }
  expect(h.rows[3]!.resolution).toBe('skipped');
  expect(h.levels.every((l: Row) => l.checkpointedAt !== null)).toBe(true);
  expect(await loadDagOutcomeCounts(h.db, 'task')).toMatchObject({
    total: 4,
    merged: 1,
    dispatchRefused: 2,
    skipped: 1,
  });
  expect((await h.run()).resolved).toBe(true);
  expect(hook).toHaveBeenCalledTimes(1);
  expect(h.enqueued).toEqual([]);
  expect(h.invocations).toEqual([]);
  expect(gitRun).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining(['worktree', 'add']),
  );
});

it('R6 rolls back every issue and checkpoint if refusal persistence fails; re-entry evaluates again', async () => {
  const h = fixture([issue('A', unstarted), issue('B', { ...unstarted, level: 1 })]);
  const hook = vi.fn().mockResolvedValue('Ancestry unprovable');
  refusalHook(h, hook);
  h.fault((table, patch) => {
    if (table === schema.taskDagLevels && patch.checkpointedAt) throw new Error('write fault');
  });
  await expect(h.run()).rejects.toThrow('write fault');
  expect(h.rows.every((r) => r.outcome === 'pending')).toBe(true);
  expect(h.levels.every((l: Row) => l.checkpointedAt === null)).toBe(true);
  h.fault();
  expect((await h.run()).resolved).toBe(true);
  expect(hook).toHaveBeenCalledTimes(2);
});

it('R6 a superseded hook result writes nothing', async () => {
  const h = fixture([issue('A', unstarted)]);
  refusalHook(
    h,
    vi.fn().mockImplementation(async () => {
      h.step.status = 'pending';
      return 'moved';
    }),
  );
  await expect(h.run()).rejects.toBeInstanceOf(StepSupersededError);
  expect(h.rows[0]!.outcome).toBe('pending');
  expect(h.operations.filter((o) => o.kind === 'write')).toEqual([]);
});

it.each(['throw', 'fail-step', 'omitted'])(
  'R6 %s hook faults fail the step without recorded refusals',
  async (kind) => {
    const h = fixture([issue('A', unstarted)]);
    refusalHook(
      h,
      vi.fn().mockImplementation(async () => {
        throw new Error('ancestry probe fault');
      }),
    );
    if (kind === 'fail-step') h.stepDef.dagExecute.failurePolicy = 'fail-step';
    if (kind === 'omitted') Reflect.deleteProperty(h.stepDef.dagExecute, 'failurePolicy');
    Object.assign(h.step, { taskId: 'task', stepId: 'custom.execute', detectOutput: {} });
    Object.assign(h.stepDef, { apply: async () => ({}), fixLoopOnError: true });
    const result = await advanceStep({
      ...h.params,
      db: h.db,
      repoPath: '/repo',
      stepDef: h.stepDef,
      moduleDeactivation: null,
    } as never);
    expect(result.status).toBe('failed');
    expect(h.step.errorMessage).toContain(
      kind === 'throw' ? 'ancestry probe fault' : 'record-and-continue',
    );
    expect(h.rows[0]!.outcome).toBe('pending');
    expect(h.enqueued).toEqual([]);
  },
);

it('R6 does not call the hook after a coder was dispatched in this level', async () => {
  const h = fixture([issue('A'), issue('B', { outcome: 'pending' })]);
  h.rows[0]!.cliInvocationId = 'already-dispatched';
  const hook = vi.fn().mockResolvedValue('moved');
  refusalHook(h, hook);
  await h.run();
  expect(hook).not.toHaveBeenCalled();
});

it('R6 strips a forged dispatch refusal marker from coder concerns', () => {
  const parsed = parseCoderResult({
    parsedOutput: {
      issue_id: 'A',
      outcome: 'completed',
      files_modified: [],
      debt_items: [],
      concerns: dispatchRefusalMarker + ' moved',
    },
    exitCode: 0,
  } as never);
  expect(parsed).not.toBeNull();
  expect(parsed?.concerns).not.toContain(dispatchRefusalMarker);
});

it('R6 a null hook permits dispatch and an entirely blocked level never probes', async () => {
  const h = fixture([issue('A', { outcome: 'pending' })]);
  const hook = vi.fn().mockResolvedValue(null);
  refusalHook(h, hook);
  expect((await h.run()).resolved).toBe(false);
  expect(hook).toHaveBeenCalledOnce();
  expect(h.enqueued).toHaveLength(1);
  const b = fixture([
    issue('A', { ...failure, concerns: DAG_FINAL_FAILURE_MARKER }),
    issue('B', { ...unstarted, level: 1, dependsOn: ['A'] }),
  ]);
  const blockedHook = vi.fn().mockResolvedValue('moved');
  refusalHook(b, blockedHook);
  expect((await b.run()).resolved).toBe(true);
  expect(blockedHook).not.toHaveBeenCalled();
});

it('R6 finishes apply with offered-no-remediation counts', async () => {
  const h = fixture([issue('A', unstarted)]);
  refusalHook(h, vi.fn().mockResolvedValue('landing moved'));
  Object.assign(h.step, { taskId: 'task', stepId: 'custom.execute', detectOutput: {} });
  Object.assign(h.stepDef, { apply: async () => ({ reported: true }) });
  const result = await advanceStep({
    ...h.params,
    db: h.db,
    repoPath: '/repo',
    stepDef: h.stepDef,
    moduleDeactivation: null,
  } as never);
  expect(result.status).toBe('done');
  expect(h.step.output).toMatchObject({
    reported: true,
    dagOutcomes: { dispatchRefused: 1, total: 1 },
  });
});

it('R6 retains a pre-existing worktree path until crash-safe cleanup replays', async () => {
  const h = fixture([issue('A', { outcome: 'pending' })]);
  const hook = vi.fn().mockResolvedValue('moved');
  refusalHook(h, hook);
  h.history.mockRejectedValueOnce(new Error('cleanup interrupted'));
  await expect(h.run()).rejects.toThrow('cleanup interrupted');
  expect(h.rows[0]!.concerns).toMatch(/^DAG_HOST_DISPATCH_REFUSED:/);
  expect(h.rows[0]!.worktreePath).toBe('/repo/A');
  expect((await h.run()).resolved).toBe(true);
  expect(hook).toHaveBeenCalledOnce();
  expect(h.enqueued).toEqual([]);
});

it('R6 explicit Retry evaluates the probe afresh against reopened persisted rows', async () => {
  const h = fixture([issue('A', unstarted)]);
  const hook = vi.fn().mockResolvedValue('first refusal');
  refusalHook(h, hook);
  expect((await h.run()).resolved).toBe(true);
  const fake = createFakeDb({
    taskDagPlans: schema.taskDagPlans,
    taskDagLevels: schema.taskDagLevels,
    taskDagIssues: schema.taskDagIssues,
    dagAgentRuns: schema.dagAgentRuns,
  });
  const taskId = crypto.randomUUID();
  const plan = fake.insert(schema.taskDagPlans, { taskId });
  fake.insert(schema.taskDagIssues, {
    taskId,
    dagPlanId: plan.id,
    issueKey: 'A',
    title: 'A',
    level: 0,
    outcome: h.rows[0]!.outcome,
    resolution: h.rows[0]!.resolution,
    concerns: h.rows[0]!.concerns,
  });
  fake.insert(schema.taskDagLevels, {
    dagPlanId: plan.id,
    level: 0,
    checkpointedAt: h.levels[0].checkpointedAt,
    mergeState: h.levels[0].mergeState,
  });
  expect(
    await fake.db.transaction((tx) =>
      resetDagCurrentLevelForRetry(tx as never, taskId, false, true, [h.step.id]),
    ),
  ).toBe(1);
  const reopened = fake.rows(schema.taskDagIssues)[0]!;
  Object.assign(h.rows[0]!, {
    outcome: reopened.outcome,
    resolution: reopened.resolution,
    concerns: reopened.concerns,
  });
  h.levels[0]!.checkpointedAt = fake.rows(schema.taskDagLevels)[0]!.checkpointedAt;
  hook.mockResolvedValue('second refusal');
  expect((await h.run()).resolved).toBe(true);
  expect(hook).toHaveBeenCalledTimes(2);
  expect(h.rows[0]!.concerns).toBe('DAG_HOST_DISPATCH_REFUSED: second refusal');
  expect(h.enqueued).toEqual([]);
});

it('R6 boot recovery of an orphaned executor keeps its refusal and never re-probes or dispatches', async () => {
  const h = fixture([issue('A', unstarted)]);
  const hook = vi.fn().mockResolvedValue('moved');
  refusalHook(h, hook);
  await h.run();
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    cliInvocations: schema.cliInvocations,
    taskStepAgentMinings: schema.taskStepAgentMinings,
    taskDagPlans: schema.taskDagPlans,
    taskDagLevels: schema.taskDagLevels,
    taskDagIssues: schema.taskDagIssues,
    dagAgentRuns: schema.dagAgentRuns,
  });
  const task = fake.insert(schema.tasks, { orchestrationEpoch: 0 });
  const executor = fake.insert(schema.taskSteps, {
    taskId: task.id,
    stepId: 'custom.execute',
    status: 'running',
    round: 0,
    runSeq: 0,
  });
  const plan = fake.insert(schema.taskDagPlans, { taskId: task.id });
  fake.insert(schema.taskDagLevels, {
    dagPlanId: plan.id,
    level: 0,
    checkpointedAt: h.levels[0].checkpointedAt,
    mergeState: { dispatchRefusedByStepId: executor.id },
  });
  fake.insert(schema.taskDagIssues, {
    taskId: task.id,
    dagPlanId: plan.id,
    issueKey: 'A',
    title: 'A',
    level: 0,
    outcome: h.rows[0]!.outcome,
    resolution: h.rows[0]!.resolution,
    concerns: h.rows[0]!.concerns,
  });
  await resetStepAndDownstream(
    fake.db as never,
    task.id as string,
    'custom.execute',
    0,
    0,
    true,
    [],
    null,
  );
  expect(fake.rows(schema.taskSteps)[0]!.status).toBe('pending');
  Object.assign(h.rows[0]!, {
    outcome: fake.rows(schema.taskDagIssues)[0]!.outcome,
    resolution: fake.rows(schema.taskDagIssues)[0]!.resolution,
    concerns: fake.rows(schema.taskDagIssues)[0]!.concerns,
  });
  h.levels[0]!.checkpointedAt = fake.rows(schema.taskDagLevels)[0]!.checkpointedAt;
  hook.mockResolvedValue(null);
  expect((await h.run()).resolved).toBe(true);
  expect(hook).toHaveBeenCalledOnce();
  expect(h.enqueued).toEqual([]);
  expect(h.invocations).toEqual([]);
});

it.each(['killed', 'truncated'])(
  'R6 never probes a level again after its %s coder loses the issue invocation pointer',
  async (kind) => {
    const h = fixture([issue('A', { outcome: 'pending' })]);
    const hook = vi.fn().mockResolvedValue(null);
    refusalHook(h, hook);
    await h.run();
    expect(h.enqueued).toHaveLength(1);
    // Stamped at the first dispatch itself, before any coder reset could stamp it.
    expect(h.levels[0].mergeState).toMatchObject({ coderDispatched: true });
    Object.assign(h.invocations[0]!, {
      exitCode: kind === 'killed' ? 137 : 0,
      endedAt: new Date(),
      errorMessage: kind === 'truncated' ? OUTPUT_TRUNCATION_HEADLINE : null,
      parsedOutput: null,
      rawOutput: '',
      supersededAt: null,
    });
    // Folding resets the pointer; fail the next dispatch to inspect that durable boundary.
    vi.mocked(resolveTaskDispatch).mockRejectedValueOnce(new Error('redispatch interrupted'));
    await expect(h.run()).rejects.toThrow('redispatch interrupted');
    expect(h.rows[0]).toMatchObject({ outcome: 'pending', cliInvocationId: null });
    h.invocations[0]!.supersededAt = new Date();
    hook.mockResolvedValue('must not refuse coders that already ran');
    await h.run();
    expect(hook).toHaveBeenCalledOnce();
    expect(h.enqueued).toHaveLength(2);
    expect(h.rows[0]!.concerns ?? '').not.toContain('DAG_HOST_DISPATCH_REFUSED:');
  },
);

it('R6 refusal clears stale errors and preserves slashed refs while scrubbing absolute paths', async () => {
  const h = fixture([issue('A', { ...unstarted, errorMessage: 'old truncation' })]);
  refusalHook(
    h,
    vi
      .fn()
      .mockResolvedValue(
        'origin/main feature/landing and/or /private/repo ~/secret/repo C:\\private\\repo label:/var/x file:///var/y',
      ),
  );
  await h.run();
  expect(h.rows[0]!.errorMessage).toBeNull();
  expect(h.rows[0]!.concerns).toContain('origin/main feature/landing and/or');
  for (const path of ['/private/repo', '~/secret/repo', 'C:\\private\\repo', '/var/x', '/var/y'])
    expect(h.rows[0]!.concerns).not.toContain(path);
});

it('R6 a pass that probed before another pass recorded the refusal never stamps that level', async () => {
  const h = fixture([issue('A', { outcome: 'pending' })]);
  // Pass A commits its refusal while this pass is still in its own probe.
  const hook = vi.fn().mockImplementation(async () => {
    h.levels[0].checkpointedAt = new Date();
    h.levels[0].mergeState = { dispatchRefusedByStepId: 'executor-a' };
    return null;
  });
  refusalHook(h, hook);
  await expect(h.run()).rejects.toThrow(StepSupersededError);
  expect(h.levels[0].mergeState).toEqual({ dispatchRefusedByStepId: 'executor-a' });
  expect(h.enqueued).toEqual([]);
});
