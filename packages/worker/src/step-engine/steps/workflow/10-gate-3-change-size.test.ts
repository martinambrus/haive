import '../../../../test/support/single-gate-submit.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';
import { finalizeDelivery } from '@haive/shared/delivery-events';
import { schema } from '@haive/database';
import { gate3CommitStep } from './10-gate-3-commit.js';
import {
  DELIVERED_SIZE_DEADLINE_MS,
  recordDeliveredSize,
  preparedDelivery,
} from './_change-size.js';
import { TaskCancelledError, type StepContext } from '../../step-definition.js';
import { gitExec } from '../../../repo/git-exec.js';
import * as classificationGit from '../../../repo/git-exec.js';
import * as classificationFork from '../../../orchestrator/fork-point-personas.js';

const state = vi.hoisted(() => ({
  root: '',
  counterFails: false,
  setupWait: undefined as undefined | (() => Promise<never>),
  onCount: () => {},
  onInitialize: () => {},
  initializeWait: undefined as undefined | (() => Promise<never>),
}));
vi.mock('../onboarding/_helpers.js', () => ({
  loadPreviousStepOutput: async (_db: unknown, _task: string, step: string) =>
    step === '01-worktree-setup'
      ? state.setupWait
        ? await state.setupWait()
        : { output: { worktreePath: state.root, baseBranch: 'main' } }
      : null,
}));
vi.mock('@haive/shared/change-size', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/change-size')>();
  return {
    ...actual,
    initializeChangeSize: async () => {
      if (state.initializeWait) return state.initializeWait();
      const count = await actual.initializeChangeSize();
      state.onInitialize();
      return (...args: Parameters<typeof count>) => {
        if (state.counterFails) throw new Error('counter failed');
        state.onCount();
        return count(...args);
      };
    },
  };
});

const dialect = new PgDialect();
type Row = { eventType: string; taskStepId: string; payload: any };
interface Fake {
  writerRows: unknown[];
  insightEvents: unknown[];
  writersSql: string[];
  writersParams: unknown[][];
  roundsParams?: unknown[];
  fixRounds: number;
  roundsSql?: string;
  writersRead?: () => Promise<unknown[]>;
}

function context() {
  const events: Row[] = [];
  const fake: Fake = {
    writerRows: [],
    insightEvents: [],
    writersSql: [],
    writersParams: [],
    fixRounds: 0,
  };
  const select = (fields?: Record<string, unknown>) => {
    let table: unknown;
    const chain: Record<string, any> = {};
    const note = (condition: any) => {
      if (fields && 'count' in fields && condition) {
        const query = dialect.sqlToQuery(condition);
        fake.roundsSql = query.sql;
        fake.roundsParams = query.params;
      }
      if (
        table &&
        getTableName(table as typeof schema.cliInvocations) === 'cli_invocations' &&
        condition
      ) {
        const query = dialect.sqlToQuery(condition);
        fake.writersSql.push(query.sql);
        fake.writersParams.push(query.params);
      }
      return chain;
    };
    Object.assign(chain, {
      from: (t: unknown) => ((table = t), chain),
      innerJoin: (_t: unknown, on: unknown) => note(on),
      leftJoin: (_t: unknown, on: unknown) => note(on),
      where: note,
      orderBy: () => chain,
      limit: () => chain,
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(
          table && getTableName(table as typeof schema.cliInvocations) === 'cli_invocations'
            ? (fake.writersRead?.() ?? fake.writerRows)
            : table && getTableName(table as typeof schema.taskEvents) === 'task_events'
              ? fields && 'count' in fields
                ? [{ count: fake.fixRounds }]
                : fake.insightEvents
              : [],
        ).then(resolve, reject),
    });
    return chain;
  };
  const db = {
    select,
    query: {
      tasks: {
        findFirst: async () => ({
          type: 'workflow',
          runListSnapshot: null,
          repositoryId: null,
          changedPaths: [],
        }),
      },
      users: { findFirst: async () => undefined },
      taskSteps: { findFirst: async () => undefined },
      taskEvents: { findFirst: async () => undefined },
    },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({
      values: (row: Row) => ({
        onConflictDoNothing: async () => {
          if (row.eventType !== 'change_size.delivered') return;
          events.push(structuredClone(row));
        },
      }),
    }),
  };
  const cancel = new AbortController();
  const ctx = {
    taskId: 't1',
    taskStepId: 'step1',
    userId: 'u1',
    round: 0,
    rerunGeneration: 0,
    repoPath: repositoryRoot,
    workspacePath: state.root,
    sandboxWorkdir: '/workspace',
    db,
    signal: cancel.signal,
    throwIfCancelled() {
      if (cancel.signal.aborted) throw new TaskCancelledError('t1');
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as StepContext;
  return { ctx, events, fake, cancel };
}

const gate = (ctx: StepContext, commit = true) =>
  gate3CommitStep.apply(ctx, {
    detected: { hasGit: true, workspacePath: state.root, dirtyFiles: 1 },
    formValues: { commit, commitMessage: 'feat: change' },
    iteration: 0,
    previousIterations: [],
  } as never);

let repositoryRoot: string;
let template: string;
const git = async (args: string[], cwd = state.root) =>
  (await gitExec(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd }))
    .stdout;
const commitAll = async () => {
  await git(['add', '-A']);
  await git(['commit', '-m', 'work']);
};

beforeAll(async () => {
  template = await mkdtemp(join(tmpdir(), 'delivered-size-template-'));
  await mkdir(join(template, 'tests'));
  await writeFile(join(template, 'a.py'), 'x = 0\n');
  await writeFile(join(template, 'tests/a.py'), 'x = 0\n');
  await git(['init', '-b', 'main'], template);
  await git(['add', '.'], template);
  await git(['commit', '-m', 'base'], template);
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});
beforeEach(async () => {
  state.counterFails = false;
  state.setupWait = undefined;
  state.initializeWait = undefined;
  state.onInitialize = () => {};
  state.onCount = () => {};
  repositoryRoot = await mkdtemp(join(tmpdir(), 'delivered-size-'));
  await cp(template, repositoryRoot, { recursive: true });
  state.root = join(repositoryRoot, '.haive/worktrees/task');
  await git(['worktree', 'add', '-b', 'work', state.root], repositoryRoot);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(repositoryRoot, { recursive: true, force: true });
});

const change = () => writeFile(join(state.root, 'a.py'), 'x = 0\ny = 1\n');

// U1a controls: preparation is observational; only owned finalization accepts it.
it('binds a recovered delivery instead of the current HEAD', async () => {
  const { ctx } = context();
  await change();
  await commitAll();
  const delivered = (await git(['rev-parse', 'HEAD'])).trim();
  await writeFile(join(state.root, 'a.py'), 'x = 0\ny = 1\nz = 2\n');
  await commitAll();
  const captured = await recordDeliveredSize(ctx, state.root, {
    outcome: 'committed',
    headCommit: delivered,
  } as never);
  expect(captured).toMatchObject({
    headCommit: delivered,
    measurement: { state: 'measured', result: { total: { net: 3 } } },
  });
});
it('does not publish an accepted delivery before the terminal transition', async () => {
  const { ctx, events } = context();
  await change();
  await gate(ctx);
  expect(events).toHaveLength(0);
});

describe('delivery preparation', () => {
  it('binds the commit result and records tree identities without publishing acceptance', async () => {
    const { ctx, events } = context();
    await change();
    const output = await gate(ctx);
    expect(output.committed).toBe(true);
    const prepared = preparedDelivery(ctx)!;
    expect(prepared).toMatchObject({
      version: 2,
      accepted: false,
      terminal: false,
      outcome: 'committed',
      headCommit: output.commitSha,
      measurement: {
        state: 'measured',
        result: { total: { net: 3 } },
        baseTree: expect.stringMatching(/^[a-f0-9]{40}$/),
        headTree: (await git(['rev-parse', 'HEAD^{tree}'])).trim(),
        diffHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(events).toHaveLength(0);
  });
  it('distinguishes a dirty decline from acceptance of a clean precommitted tree', async () => {
    const { ctx } = context();
    await change();
    await gate(ctx, false);
    expect(preparedDelivery(ctx)).toMatchObject({
      outcome: 'declined',
      partial: true,
      unknownReason: 'commit skipped',
    });
    await commitAll();
    await gate(ctx, false);
    expect(preparedDelivery(ctx)).toMatchObject({
      outcome: 'accepted_clean_tree',
      partial: false,
      measurement: { result: { total: { net: 3 } } },
    });
  });
  it('is unknown, never zero, when no changed file can be measured', async () => {
    const { ctx } = context();
    await writeFile(join(state.root, 'main.rs'), 'fn main() {}\n');
    await gate(ctx);
    expect(preparedDelivery(ctx)).toMatchObject({
      partial: true,
      unknownReason: 'No changed file could be measured.',
      measurement: {
        state: 'unknown',
        reason: 'No changed file could be measured.',
        baseCommit: (await git(['rev-parse', 'main'])).trim(),
        baseTree: (await git(['rev-parse', 'main^{tree}'])).trim(),
        headTree: (await git(['rev-parse', 'HEAD^{tree}'])).trim(),
        diffHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        files: [{ path: 'main.rs', size: null }],
      },
    });
    expect(preparedDelivery(ctx)!.measurement.result?.total.net ?? null).toBeNull();
    expect(preparedDelivery(ctx)!.measurement.result?.total.churn ?? null).toBeNull();
  });
  it('does not fail the commit when the counter fails', async () => {
    const { ctx } = context();
    state.counterFails = true;
    await change();
    expect((await gate(ctx)).committed).toBe(true);
    expect(preparedDelivery(ctx)).toMatchObject({
      unknownReason: 'Measurement unavailable.',
      measurement: { state: 'unknown' },
    });
  });
  it('bounds initialization and measurement and never persists late work', async () => {
    const { ctx, events } = context();
    await change();
    await commitAll();
    const headCommit = (await git(['rev-parse', 'HEAD'])).trim();
    expect(DELIVERED_SIZE_DEADLINE_MS).toBe(30000);
    const value = await recordDeliveredSize(
      ctx,
      state.root,
      { outcome: 'committed', headCommit },
      AbortSignal.abort(),
    );
    expect(preparedDelivery(ctx)).toBe(value);
    expect(value).toMatchObject({
      unknownReason: 'Measurement exceeded its time limit.',
      terminal: false,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([]);
  });
  it('propagates cancellation without acceptance', async () => {
    const { ctx, events, cancel } = context();
    await change();
    await commitAll();
    state.onCount = () => cancel.abort();
    await expect(
      recordDeliveredSize(ctx, state.root, {
        outcome: 'committed',
        headCommit: (await git(['rev-parse', 'HEAD'])).trim(),
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(preparedDelivery(ctx)).toBeUndefined();
    expect(events).toEqual([]);
  });
});

it('a clean fork with no committed work remains nothing to commit', async () => {
  const { ctx } = context();
  await gate(ctx);
  expect(preparedDelivery(ctx)).toMatchObject({
    outcome: 'nothing_to_commit',
    measurement: { state: 'unknown', reason: 'no committed change' },
  });
});
it('a missing delivered SHA stays unknown without substituting HEAD', async () => {
  const { ctx } = context();
  await change();
  await commitAll();
  const captured = await recordDeliveredSize(ctx, state.root, {
    outcome: 'committed',
    headCommit: null,
  });
  expect(captured).toMatchObject({
    headCommit: null,
    partial: true,
    measurement: { state: 'unknown' },
  });
});

describe('retained delivery controls', () => {
  it('snapshots exact writers and fix events, retaining failed/superseded passes', async () => {
    const { ctx, fake } = context();
    const row = (invocationId: string, served: string | null, role = 'implementation') => ({
      invocationId,
      taskStepId: 's',
      stepId: '07-phase-2-implement',
      generation: 1,
      round: 0,
      identity: { served, source: 'stream-json', match: 'exact' },
      purpose: {
        invocationId,
        taskStepId: 's',
        stepId: '07-phase-2-implement',
        generation: 1,
        round: 0,
        issueId: null,
        role,
        providerId: 'deleted',
        cliName: 'codex',
      },
    });
    fake.writerRows = [row('a', 'm1'), row('b', 'm1'), row('reviewer', 'other', 'read_only')];
    fake.fixRounds = 3;
    await change();
    await gate(ctx);
    expect(preparedDelivery(ctx)).toMatchObject({ attribution: 'pure', outerFixRounds: 3 });
    expect(fake.roundsSql).toContain('"task_events"."task_id" = $1');
    expect(fake.roundsSql).toContain('"task_events"."event_type" = $2');
    expect(fake.roundsParams).toEqual([ctx.taskId, 'fix_loop.started', expect.any(String)]);
    expect(fake.roundsSql).toContain('"task_events"."created_at" <= ');
    expect(preparedDelivery(ctx)!.writers?.map((w) => w.invocationId)).toEqual(['a', 'b']);
    expect(preparedDelivery(ctx)!.writers?.[0]).toMatchObject({
      cliName: 'codex',
      providerId: 'deleted',
      served: 'm1',
      identitySource: 'stream-json',
    });
    const sql = fake.writersSql.join(' | ');
    expect(sql).toContain('"cli_invocations"."task_step_id" = "task_steps"."id"');
    expect(sql).toContain('"cli_invocations"."task_id" = ');
    expect(sql).toContain('"cli_invocations"."started_at" is not null');
    expect(sql).toContain('"cli_invocations"."started_at" <= ');
    expect(sql).toContain('"cli_invocations"."summary_for_step_id" is null');
    expect(sql).not.toContain('superseded_at');
    expect(sql).not.toContain('exit_code');
    expect(fake.writersSql[1]).toBe(
      `("task_events"."payload"->>'invocationId' = "cli_invocations"."id"::text and "task_events"."task_id" = "cli_invocations"."task_id" and "task_events"."event_type" = $1)`,
    );
    expect(fake.writersParams[1]).toEqual(['invocation.purpose']);
    expect(fake.writersParams[2]).toEqual([ctx.taskId, expect.any(String)]);
  });

  it('records legitimate zero outer fix rounds for a captured lifecycle', async () => {
    const { ctx, fake } = context();
    fake.writerRows = [
      {
        invocationId: 'a',
        taskStepId: 's',
        stepId: '07',
        generation: 0,
        round: 4,
        identity: { served: 'm' },
        purpose: {
          invocationId: 'a',
          taskStepId: 's',
          stepId: '07',
          generation: 0,
          round: 4,
          issueId: null,
          role: 'implementation',
          providerId: 'p',
          cliName: 'codex',
        },
      },
    ];
    await change();
    await gate(ctx);
    expect(preparedDelivery(ctx)!.outerFixRounds).toBe(0);
  });

  it('measures what the commit holds, not what is left on disk', async () => {
    const { ctx } = context();
    await git(['rm', '--cached', 'a.py']);
    await writeFile(join(state.root, '.gitignore'), 'a.py\n');
    const output = await gate(ctx);
    expect(output.committed).toBe(true);
    const committed = preparedDelivery(ctx)!.measurement;
    expect(committed.state).toBe('measured');
    expect(committed.result?.total.net).toBeLessThan(0);
    await writeFile(join(state.root, 'tests/a.py'), 'x = 0\ny = 1\n');
    await writeFile(join(state.root, 'a.py'), 'x = 0\ny = 1\nz = 2\n');
    await recordDeliveredSize(ctx, state.root, {
      outcome: 'committed',
      headCommit: output.commitSha,
    });
    expect(preparedDelivery(ctx)!.measurement).toEqual(committed);
  });

  it('returns the normal gate output when writersRead outlives the deadline', async () => {
    const { ctx, events, fake } = context();
    await change();
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    let fail!: (err: Error) => void;
    fake.writersRead = () =>
      new Promise<never>((_resolve, reject) => {
        fail = reject;
        setImmediate(() => deadline.abort());
      });
    const output = await gate(ctx);
    expect(output).toMatchObject({
      committed: true,
      commitSha: (await git(['rev-parse', 'HEAD'])).trim(),
      message: 'feat: change',
    });
    expect(ctx.logger.warn).toHaveBeenCalled();
    const prepared = preparedDelivery(ctx)!;
    expect(prepared).toMatchObject({
      terminal: false,
      accepted: false,
      writers: null,
      unknownReason: null,
      measurement: { state: 'measured', result: { total: { net: 3 } } },
    });
    await finalizeDelivery(
      ctx.db,
      {
        id: ctx.taskStepId,
        taskId: ctx.taskId,
        stepId: '10-gate-3-commit',
        rerunGeneration: 0,
        round: 0,
        output,
        endedAt: new Date(),
      },
      prepared,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({
      accepted: true,
      terminal: true,
      headCommit: output.commitSha,
      measurement: { state: 'measured', result: { total: { net: 3 } } },
      writers: null,
    });
    // vitest fails the run on an unhandled rejection.
    fail(new Error('late failure'));
    await new Promise((resolve) => setImmediate(resolve));
  }, 10_000);

  it('appends no row when a cancel arrives during the writers read', async () => {
    const { ctx, events, fake, cancel } = context();
    await change();
    await commitAll();
    fake.writersRead = async () => {
      cancel.abort();
      return [];
    };
    await expect(
      recordDeliveredSize(ctx, state.root, {
        outcome: 'committed',
        headCommit: (await git(['rev-parse', 'HEAD'])).trim(),
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(preparedDelivery(ctx)).toBeUndefined();
    expect(events).toEqual([]);
  });
});

it('recovers the landed commit when HEAD has advanced and finalizes that commit size', async () => {
  const { ctx, events } = context();
  await change();
  await git(['add', '-A']);
  await gitExec(
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'delivered'],
    {
      cwd: state.root,
      env: { GIT_REFLOG_ACTION: 'gate3-commit-recovered' },
    },
  );
  const delivered = (await git(['rev-parse', 'HEAD'])).trim();
  await writeFile(join(state.root, 'a.py'), 'x = 0\ny = 1\nz = 2\n');
  await commitAll();
  expect((await git(['rev-parse', 'HEAD'])).trim()).not.toBe(delivered);
  const receipts = await import('../../apply-receipt.js');
  vi.spyOn(receipts, 'withReceipt').mockResolvedValueOnce({
    id: 'recovered',
    kind: 'gate3-commit',
    result: null,
    input: JSON.stringify({
      generation: 0,
      message: 'delivered',
      verificationStamp: null,
      excludedRepositories: [],
      credentialScan: { hits: [], omitted: 0, files: 1, incomplete: [] },
    }),
  } as never);
  const output = await gate(ctx);
  expect(output.commitSha).toBe(delivered);
  expect(preparedDelivery(ctx)).toMatchObject({
    headCommit: delivered,
    measurement: { state: 'measured', result: { total: { net: 3 } } },
  });
  await finalizeDelivery(
    ctx.db,
    {
      id: ctx.taskStepId,
      taskId: ctx.taskId,
      stepId: '10-gate-3-commit',
      rerunGeneration: 0,
      round: 0,
      output,
      endedAt: new Date(),
    },
    preparedDelivery(ctx),
  );
  expect(events).toHaveLength(1);
  expect(events[0]!.payload).toMatchObject({
    accepted: true,
    headCommit: delivered,
    measurement: { state: 'measured', result: { total: { net: 3 } } },
  });
});

describe('delivery classification independent of measurement', () => {
  it.each(['parser timeout', 'directory open', 'counter'] as const)(
    'accepts a clean precommitted tree with unknown size after %s fails',
    async (fault) => {
      const { ctx, events } = context();
      await change();
      await commitAll();
      const headCommit = (await git(['rev-parse', 'HEAD'])).trim();
      vi.resetModules();
      const { recordDeliveredSize: record } = await import('./_change-size.js');
      const deadline = new AbortController();
      if (fault === 'parser timeout') {
        state.initializeWait = () => {
          deadline.abort();
          return new Promise<never>(() => {});
        };
      } else if (fault === 'directory open') {
        const fs = await import('@haive/shared/fs-safe');
        const open = fs.openDirNoFollow;
        let initialized = false;
        state.onInitialize = () => {
          initialized = true;
        };
        vi.spyOn(fs, 'openDirNoFollow').mockImplementation((...args) => {
          if (initialized) throw new Error('measurement directory unavailable');
          return open(...args);
        });
      } else state.counterFails = true;
      const prepared = await record(
        ctx,
        state.root,
        { outcome: 'nothing_to_commit' },
        deadline.signal,
      );
      expect(prepared).toMatchObject({
        outcome: 'accepted_clean_tree',
        headCommit,
        measurement: { state: 'unknown' },
        partial: true,
        unknownReason: expect.any(String),
      });
      await finalizeDelivery(
        ctx.db,
        {
          id: ctx.taskStepId,
          taskId: ctx.taskId,
          stepId: '10-gate-3-commit',
          rerunGeneration: 0,
          round: 0,
          output: { committed: false, commitSha: null, message: 'nothing to commit' },
          endedAt: new Date(),
        },
        prepared,
      );
      expect(events[0]!.payload).toMatchObject({
        accepted: true,
        headCommit,
        measurement: { state: 'unknown' },
      });
    },
  );
  it('keeps a clean fork point unaccepted even when the counter fails', async () => {
    const { ctx, events } = context();
    state.counterFails = true;
    await gate(ctx);
    const prepared = preparedDelivery(ctx)!;
    expect(prepared.outcome).toBe('nothing_to_commit');
    await finalizeDelivery(
      ctx.db,
      {
        id: ctx.taskStepId,
        taskId: ctx.taskId,
        stepId: '10-gate-3-commit',
        rerunGeneration: 0,
        round: 0,
        output: { committed: false },
        endedAt: new Date(),
      },
      prepared,
    );
    expect(events[0]!.payload).toMatchObject({
      accepted: false,
      outcome: 'nothing_to_commit',
      measurement: { state: 'unknown' },
    });
  });
});

it.each(['fork lookup', 'setup read'] as const)(
  'returns the normal gate output when the %s outlives the deadline',
  async (read) => {
    const { ctx } = context();
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const wait = () => {
      setImmediate(() => deadline.abort());
      return new Promise<never>(() => {});
    };
    let classificationReady = false;
    const exec = classificationGit;
    const originalGit = exec.gitExec;
    vi.spyOn(exec, 'gitExec').mockImplementation(async (args, opts) => {
      const result = await originalGit(args, opts);
      if (args.includes('-uall')) {
        classificationReady = true;
        if (read === 'setup read') state.setupWait = wait;
      }
      return result;
    });
    if (read === 'fork lookup') {
      const fork = classificationFork;
      const original = fork.resolveForkPoint;
      vi.spyOn(fork, 'resolveForkPoint').mockImplementation((cwd, base, opts) =>
        classificationReady ? wait() : original(cwd, base, opts),
      );
    }
    const output = await gate(ctx, false);
    expect(output).toMatchObject({ committed: false, commitSha: null });
    expect(preparedDelivery(ctx)).toMatchObject({
      outcome: 'declined',
      measurement: { state: 'unknown' },
      unknownReason: 'Measurement exceeded its time limit.',
    });
  },
);

it.each(['declined', 'nothing_to_commit'] as const)(
  'keeps %s unaccepted on a clean tree when the fork lookup fails',
  async (outcome) => {
    const { ctx, events } = context();
    await change();
    await commitAll();
    const fork = await import('../../../orchestrator/fork-point-personas.js');
    vi.spyOn(fork, 'resolveForkPoint').mockResolvedValue(null);
    // Use this module instance after the parser-failure controls reset the module cache.
    const { recordDeliveredSize: record } = await import('./_change-size.js');
    const prepared = await record(ctx, state.root, { outcome });
    expect(prepared.outcome).toBe(outcome);
    await finalizeDelivery(
      ctx.db,
      {
        id: ctx.taskStepId,
        taskId: ctx.taskId,
        stepId: '10-gate-3-commit',
        rerunGeneration: 0,
        round: 0,
        output: { committed: false, commitSha: null, message: 'commit skipped' },
        endedAt: new Date(),
      },
      prepared,
    );
    expect(events[0]!.payload).toMatchObject({ outcome, accepted: false, terminal: true });
  },
);

it('returns at the deadline when the directory open stalls, and closes a late descriptor', async () => {
  const { ctx } = context();
  await change();
  await commitAll();
  const fs = await import('@haive/shared/fs-safe');
  type Held = Awaited<ReturnType<typeof fs.openDirNoFollow>>;
  let release: (dir: Held) => void = () => {};
  const close = vi.fn(async () => {});
  vi.spyOn(fs, 'openDirNoFollow').mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }) as ReturnType<typeof fs.openDirNoFollow>,
  );
  const { recordDeliveredSize: record } = await import('./_change-size.js');
  const deadline = new AbortController();
  const pending = record(ctx, state.root, { outcome: 'nothing_to_commit' }, deadline.signal);
  deadline.abort();
  expect(await pending).toMatchObject({
    outcome: 'nothing_to_commit',
    measurement: { state: 'unknown' },
    unknownReason: 'Measurement exceeded its time limit.',
  });
  release({ fd: -1, close } as unknown as Held);
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});

it('keeps the skip reason when the counter initialization outlives the deadline', async () => {
  const { ctx } = context();
  await change();
  vi.resetModules();
  const { recordDeliveredSize: record } = await import('./_change-size.js');
  const deadline = new AbortController();
  state.initializeWait = () => {
    deadline.abort();
    return new Promise<never>(() => {});
  };
  try {
    const prepared = await record(ctx, state.root, { outcome: 'declined' }, deadline.signal);
    expect(prepared).toMatchObject({
      outcome: 'declined',
      measurement: { state: 'unknown' },
      unknownReason: 'commit skipped',
    });
  } finally {
    // This module instance holds the initialization that never settles; later tests get a fresh one.
    vi.resetModules();
  }
});

it.each(['dirty skip', 'clean fork', 'counter failure', 'directory failure'] as const)(
  'retains writers and counter versions for %s',
  async (path) => {
    const { ctx, fake } = context();
    fake.writerRows = [
      {
        invocationId: 'writer',
        taskStepId: 's',
        stepId: '07-phase-2-implement',
        generation: 0,
        round: 0,
        identity: { requested: 'asked', served: 'served' },
        purpose: {
          invocationId: 'writer',
          taskStepId: 's',
          stepId: '07-phase-2-implement',
          generation: 0,
          round: 0,
          issueId: null,
          role: 'implementation',
          providerId: 'p',
          cliName: 'codex',
        },
      },
    ];
    const { recordDeliveredSize: record } = await import('./_change-size.js');
    if (path === 'dirty skip') await change();
    if (path === 'counter failure') {
      await change();
      await commitAll();
      state.counterFails = true;
    }
    if (path === 'directory failure') {
      const fs = await import('@haive/shared/fs-safe');
      vi.spyOn(fs, 'openDirNoFollow').mockRejectedValue(new Error('directory unavailable'));
    }
    const value = await record(ctx, state.root, { outcome: 'declined' });
    expect(value).toMatchObject({
      outcome: path === 'counter failure' ? 'accepted_clean_tree' : 'declined',
      counterVersion: expect.any(Number),
      runtimeVersion: expect.any(String),
      grammarPackageVersion: expect.any(String),
      writers: [
        {
          stepId: '07-phase-2-implement',
          invocationId: 'writer',
          cliName: 'codex',
          served: 'served',
          role: 'implementation',
        },
      ],
    });
  },
);
