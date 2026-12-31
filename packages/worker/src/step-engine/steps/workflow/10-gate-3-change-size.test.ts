import '../../../../test/support/single-gate-submit.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema } from '@haive/database';
import { gate3CommitStep } from './10-gate-3-commit.js';
import { DELIVERED_SIZE_DEADLINE_MS, recordDeliveredSize } from './_change-size.js';
import { TaskCancelledError, type StepContext } from '../../step-definition.js';
import { gitExec } from '../../../repo/git-exec.js';

const state = vi.hoisted(() => ({ root: '', counterFails: false, onCount: () => {} }));
vi.mock('../onboarding/_helpers.js', () => ({
  loadPreviousStepOutput: async (_db: unknown, _task: string, step: string) =>
    step === '01-worktree-setup'
      ? { output: { worktreePath: state.root, baseBranch: 'main' } }
      : null,
}));
vi.mock('@haive/shared/change-size', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/shared/change-size')>();
  return {
    ...actual,
    initializeChangeSize: async () => {
      const count = await actual.initializeChangeSize();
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
  insertFails: boolean;
  writersSql: string[];
  writersRead?: () => Promise<unknown[]>;
  insertWait?: () => Promise<void>;
}

function context() {
  const events: Row[] = [];
  const fake: Fake = { writerRows: [], insightEvents: [], insertFails: false, writersSql: [] };
  const select = () => {
    let table: unknown;
    const chain: Record<string, any> = {};
    const note = (condition: any) => {
      if (table === schema.cliInvocations && condition)
        fake.writersSql.push(dialect.sqlToQuery(condition).sql);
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
          table === schema.cliInvocations
            ? (fake.writersRead?.() ?? fake.writerRows)
            : table === schema.taskEvents
              ? fake.insightEvents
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
      values: async (row: Row) => {
        if (row.eventType !== 'change_size.delivered') return;
        if (fake.insertFails) throw new Error('insert failed');
        if (fake.insertWait) return fake.insertWait();
        events.push(structuredClone(row));
      },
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

describe('delivered change size at gate 3', () => {
  it('writes one row for the commit path, leaving a test file out of the net', async () => {
    const { ctx, events } = context();
    await change();
    expect((await gate(ctx)).committed).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      taskStepId: 'step1',
      payload: {
        counterVersion: 1,
        runtimeVersion: expect.any(String),
        grammarPackageVersion: expect.any(String),
        headSha: (await git(['rev-parse', 'HEAD'])).trim(),
        committed: true,
        measurement: { state: 'measured', result: { total: { net: 3 } } },
        writers: [],
      },
    });
    await writeFile(join(state.root, 'tests/a.py'), 'x = 0\ny = 1\nz = 2\n');
    await gate(ctx);
    const { result } = events[1]!.payload.measurement;
    expect(result.total.net).toBe(3);
    expect(result.excluded).toContain('tests/a.py');
  });

  it('measures committed work on a clean tree, and calls HEAD at the fork point unknown', async () => {
    const { ctx, events } = context();
    expect((await gate(ctx, false)).message).toBe('commit skipped');
    expect(events[0]!.payload.measurement).toEqual({
      state: 'unknown',
      reason: 'no committed change',
    });
    await change();
    await commitAll();
    await gate(ctx, false);
    expect(events[1]!.payload).toMatchObject({
      committed: false,
      measurement: { state: 'measured', result: { total: { net: 3 } } },
    });
    expect((await gate(ctx)).message).toBe('nothing to commit');
    expect(events[2]!.payload).toMatchObject({
      committed: false,
      measurement: { state: 'measured', result: { total: { net: 3 } } },
    });
  });

  it('is unknown when the commit is skipped over a dirty tree', async () => {
    const { ctx, events } = context();
    await change();
    await gate(ctx, false);
    expect(events[0]!.payload.measurement).toEqual({ state: 'unknown', reason: 'commit skipped' });
  });

  it('is unknown, never zero, when no changed file can be measured', async () => {
    const { ctx, events } = context();
    await writeFile(join(state.root, 'main.rs'), 'fn main() {}\n');
    await gate(ctx);
    expect(events[0]!.payload.measurement).toEqual({
      state: 'unknown',
      reason: 'No changed file could be measured.',
    });
  });

  it.each(['counter', 'insert'])(
    'leaves the gate output as on success when the %s throws',
    async (fault) => {
      const { ctx, events, fake } = context();
      await change();
      if (fault === 'counter') state.counterFails = true;
      else fake.insertFails = true;
      const output = await gate(ctx);
      const sha = (await git(['rev-parse', 'HEAD'])).trim();
      expect(output).toEqual({
        committed: true,
        commitSha: sha,
        message: 'feat: change',
        credentialScan: { candidates: 0, omitted: 0, files: 1, incomplete: expect.anything() },
      });
      expect((await git(['status', '--porcelain'])).trim()).toBe('');
      expect(events.map((e) => e.payload.measurement.state)).toEqual(
        fault === 'counter' ? ['unknown'] : [],
      );
      expect(ctx.logger.warn).toHaveBeenCalled();
    },
  );

  it('is unknown when its deadline has passed, before or during the measurement', async () => {
    expect(DELIVERED_SIZE_DEADLINE_MS).toBe(30_000);
    const { ctx, events } = context();
    await change();
    await commitAll();
    await recordDeliveredSize(ctx, state.root, true, AbortSignal.abort());
    const late = new AbortController();
    state.onCount = () => late.abort();
    await recordDeliveredSize(ctx, state.root, true, late.signal);
    expect(events.map((e) => e.payload.measurement)).toEqual(
      Array(2).fill({ state: 'unknown', reason: 'Measurement exceeded its time limit.' }),
    );
  });

  it('propagates a task cancel and writes nothing', async () => {
    const { ctx, events, cancel } = context();
    await change();
    await commitAll();
    state.onCount = () => cancel.abort();
    await expect(recordDeliveredSize(ctx, state.root, true)).rejects.toBeInstanceOf(
      TaskCancelledError,
    );
    expect(events).toEqual([]);
  });

  it('records who ran, keeping superseded runs apart and an unreported model null', async () => {
    const { ctx, events, fake } = context();
    const run = (provider: string, served: string | null, supersededAt: Date | null = null) => ({
      stepId: '07-phase-2-implement',
      provider,
      identity: { requested: 'asked', served },
      supersededAt,
    });
    fake.writerRows = [
      run('claude-code', 'm1'),
      run('claude-code', 'm1'),
      run('claude-code', 'm1', new Date()),
      run('codex', null),
      { stepId: '07-phase-2-implement', provider: null, identity: null, supersededAt: null },
    ];
    await change();
    await gate(ctx);
    const base = { stepId: '07-phase-2-implement', requested: 'asked' };
    expect(events[0]!.payload.writers).toEqual([
      { ...base, provider: 'claude-code', served: 'm1', superseded: false, count: 2 },
      { ...base, provider: 'claude-code', served: 'm1', superseded: true, count: 1 },
      { ...base, provider: 'codex', served: null, superseded: false, count: 1 },
      { ...base, provider: null, requested: null, served: null, superseded: false, count: 1 },
    ]);
    // Summary runs carry no task_step_id, so the join on it leaves them out.
    const sql = fake.writersSql.join(' | ');
    expect(sql).toContain('"cli_invocations"."task_step_id" = "task_steps"."id"');
    expect(sql).toContain('"cli_invocations"."task_id" = ');
    expect(sql).toContain('"cli_invocations"."started_at" is not null');
    expect(sql).not.toContain('superseded_at');
  });

  it('writes no row when the gate asks for a new approval', async () => {
    const { ctx, events, fake } = context();
    fake.insightEvents = [{ payload: { version: 1, batchId: 'b', kind: 'verify_failed' } }];
    await change();
    expect((await gate(ctx)).approvalRequired).toBe(true);
    expect(events).toEqual([]);
  });

  it('appends on a second pass and leaves the earlier row alone', async () => {
    const { ctx, events } = context();
    await change();
    await gate(ctx);
    const first = structuredClone(events[0]);
    await writeFile(join(state.root, 'a.py'), 'x = 0\ny = 1\nz = 2\n');
    await gate(ctx);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual(first);
    expect(events[1]!.payload.measurement.result.total.net).toBe(6);
  });

  it('measures what the commit holds, not what is left on disk', async () => {
    const { ctx, events } = context();
    await git(['rm', '--cached', 'a.py']);
    await writeFile(join(state.root, '.gitignore'), 'a.py\n');
    expect((await gate(ctx)).committed).toBe(true);
    const committed = events[0]!.payload.measurement;
    expect(committed.state).toBe('measured');
    expect(committed.result.total.net).toBeLessThan(0);
    await writeFile(join(state.root, 'tests/a.py'), 'x = 0\ny = 1\n');
    await writeFile(join(state.root, 'a.py'), 'x = 0\ny = 1\nz = 2\n');
    await recordDeliveredSize(ctx, state.root, true);
    expect(events[1]!.payload.measurement).toEqual(committed);
  });

  it.each(['writersRead', 'insertWait'] as const)(
    'returns the normal gate output when %s outlives the deadline',
    async (wait) => {
      const { ctx, events, fake } = context();
      await change();
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      let fail!: (err: Error) => void;
      fake[wait] = () =>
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
      expect(events.map((e) => [e.payload.measurement.state, e.payload.writers])).toEqual(
        wait === 'writersRead' ? [['measured', null]] : [],
      );
      // vitest fails the run on an unhandled rejection.
      fail(new Error('late failure'));
      await new Promise((resolve) => setImmediate(resolve));
    },
    10_000,
  );

  it('appends no row when a cancel arrives during the writers read', async () => {
    const { ctx, events, fake, cancel } = context();
    await change();
    await commitAll();
    fake.writersRead = async () => {
      cancel.abort();
      return [];
    };
    await expect(recordDeliveredSize(ctx, state.root, true)).rejects.toBeInstanceOf(
      TaskCancelledError,
    );
    expect(events).toEqual([]);
  });
});
