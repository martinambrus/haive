import '../../../../test/support/single-gate-submit.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { schema } from '@haive/database';
import { gate3CommitStep } from './10-gate-3-commit.js';
import {
  DELIVERED_SIZE_DEADLINE_MS,
  recordDeliveredSize,
  preparedDelivery,
} from './_change-size.js';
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
      measurement: { state: 'unknown', reason: 'No changed file could be measured.' },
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
