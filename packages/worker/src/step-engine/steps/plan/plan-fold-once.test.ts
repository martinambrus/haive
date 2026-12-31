import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { PlanPatchError } from '@haive/shared/plan';
import type { ApplyPlanPatchResult } from '@haive/shared/plan';
import type { AgentMiningResult, StepContext } from '../../step-definition.js';
import { applyAgentPatch, applyAgentPatchOnce } from './_plan-prompt.js';
import { foldSequenceResults } from './03-plan-sequence.js';
import { partialApplyNote, planBuildStep } from './01-plan-build.js';
import { foldCoverageResults } from './02-plan-coverage.js';
import { ensureSemanticExpansionResolution } from './_plan-semantic-stop.js';

vi.mock('../../../repo/git-exec.js', async (original) => ({
  ...(await original<typeof import('../../../repo/git-exec.js')>()),
  gitExec: async () => ({ stdout: 'head' }),
}));
vi.mock('../../../plan/mirror.js', () => ({ writePlanMirror: async () => [] }));
vi.mock('@haive/shared/plan', async (original) => ({
  ...(await original<typeof import('@haive/shared/plan')>()),
  loadPlanSkeletons: async () => [{ id: 'root', parentId: null }],
  loadPlanEdges: async () => [],
}));
vi.mock('./_plan-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./_plan-prompt.js')>();
  return { ...actual, applyAgentPatch: vi.fn() };
});
vi.mock('./_plan-semantic-stop.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./_plan-semantic-stop.js')>();
  return {
    ...actual,
    ensureSemanticExpansionResolution: vi.fn(
      async (_db: unknown, _repo: unknown, _self: unknown, ops: unknown[]) => ops,
    ),
  };
});
vi.mock('./_plan-breadth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./_plan-breadth.js')>();
  return { ...actual, assertPlanPatchWithinBreadth: vi.fn(async () => {}) };
});

function conditionColumns(node: unknown, acc: string[] = []): string[] {
  if (!node || typeof node !== 'object') return acc;
  const obj = node as Record<string, unknown>;
  if (typeof obj.name === 'string' && 'columnType' in obj) acc.push(obj.name);
  const chunks = obj.queryChunks;
  if (Array.isArray(chunks)) for (const c of chunks) conditionColumns(c, acc);
  return acc;
}

function conditionValues(node: unknown, acc: unknown[] = []): unknown[] {
  if (!node || typeof node !== 'object') return acc;
  const obj = node as Record<string, unknown>;
  if ('value' in obj && 'encoder' in obj) acc.push(obj.value);
  const chunks = obj.queryChunks;
  if (Array.isArray(chunks)) for (const c of chunks) conditionValues(c, acc);
  return acc;
}

/** The claim sets only `consumed_at`; every other write is a stamp, recorded with
 *  whether it went through the transaction. */
function fakeDb(opts: { claimedElsewhere?: boolean } = {}) {
  const claims: unknown[] = [];
  const stamps: { values: Record<string, unknown>; cond: unknown; inTransaction: boolean }[] = [];
  const update = (inTransaction: boolean) => () => ({
    set: (values: Record<string, unknown>) => ({
      where: (cond: unknown) => {
        if ('consumedAt' in values && !('status' in values)) {
          claims.push(cond);
          return { returning: async () => (opts.claimedElsewhere ? [] : [{ id: 'row' }]) };
        }
        stamps.push({ values, cond, inTransaction });
        return Promise.resolve();
      },
    }),
  });
  const db: Record<string, unknown> = {
    update: update(false),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  };
  db.transaction = async (fn: (tx: unknown) => unknown) =>
    fn({ ...db, update: update(true), inTransaction: true });
  return { db: db as unknown as Database, claims, stamps };
}

const ctx = (db: Database) =>
  ({
    db,
    taskId: 'task-1',
    taskStepId: 'step-row',
    logger: { warn: () => {}, info: () => {} },
  }) as unknown as StepContext;

const applied = {
  created: [],
  updated: [],
  dropped: [],
  strippedCodeLinks: [],
} as unknown as ApplyPlanPatchResult;
const thinner = {
  created: [],
  updated: [],
  dropped: ['one op'],
  strippedCodeLinks: [],
} as unknown as ApplyPlanPatchResult;
const noNote = () => null;

describe('applyAgentPatchOnce', () => {
  it('retries a transient busy outside the claim transaction and folds the same reply', async () => {
    vi.useFakeTimers();
    try {
      const { db, claims, stamps } = fakeDb();
      const write = vi
        .fn()
        .mockRejectedValueOnce(new PlanPatchError('busy', 'busy'))
        .mockResolvedValue(applied);
      const result = applyAgentPatchOnce(ctx(db), 'agent-a', write, () => 'Applied').then(
        (value) => ({ value, error: null }),
        (error) => ({ value: null, error }),
      );
      await vi.runAllTimersAsync();
      expect((await result).value).toBe(applied);
      expect(write).toHaveBeenCalledTimes(2);
      expect(claims).toHaveLength(2);
      expect(stamps).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds persistent busy and gives a truthful retry instruction', async () => {
    vi.useFakeTimers();
    try {
      const { db, claims, stamps } = fakeDb();
      const write = vi.fn().mockRejectedValue(new PlanPatchError('busy', 'busy'));
      const result = applyAgentPatchOnce(ctx(db), 'agent-a', write, noNote).catch((error) => error);
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({
        kind: 'busy',
        message: 'The plan stayed busy. Try again.',
      });
      expect(write).toHaveBeenCalledTimes(5);
      expect(claims).toHaveLength(5);
      expect(stamps).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes the reply inside the transaction that claims its row', async () => {
    const { db, claims } = fakeDb();
    const write = vi.fn(async (_tx: unknown) => applied);
    await applyAgentPatchOnce(ctx(db), 'agent-a', write, noNote);

    expect(write).toHaveBeenCalledTimes(1);
    expect((write.mock.calls[0]![0] as { inTransaction?: boolean }).inTransaction).toBe(true);
    expect(conditionColumns(claims[0])).toEqual(
      expect.arrayContaining(['task_step_id', 'agent_id', 'consumed_at']),
    );
    expect(conditionValues(claims[0])).toEqual(expect.arrayContaining(['step-row', 'agent-a']));
  });

  it('leaves a reply another pass already claimed to that pass', async () => {
    const { db } = fakeDb({ claimedElsewhere: true });
    const write = vi.fn(async (_tx: unknown) => applied);

    expect(await applyAgentPatchOnce(ctx(db), 'agent-a', write, noNote)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('records the note on the claimed row in the same transaction', async () => {
    // Every later pass skips a claimed reply, so a note written after the commit is lost for good.
    const { db, stamps } = fakeDb();
    await applyAgentPatchOnce(
      ctx(db),
      'agent-a',
      async () => thinner,
      (a) => partialApplyNote(a.dropped),
    );

    expect(stamps).toHaveLength(1);
    expect(stamps[0]).toMatchObject({
      values: { errorMessage: 'plan patch partially applied: one op' },
      inTransaction: true,
    });
    expect(conditionColumns(stamps[0]!.cond)).toEqual(['id']);
    expect(conditionValues(stamps[0]!.cond)).toEqual(['row']);
  });

  it('writes no note when the outcome has none', async () => {
    const { db, stamps } = fakeDb();
    await applyAgentPatchOnce(
      ctx(db),
      'agent-a',
      async () => applied,
      (a) => partialApplyNote(a.dropped),
    );
    expect(stamps).toEqual([]);
  });
});

describe('foldCoverageResults', () => {
  const reply = {
    agentId: 'plan-coverage-x',
    agentTitle: 'Coverage',
    status: 'done',
    output: { ops: [{ op: 'upsert', nodeRef: 'n1', title: 'Consent' }] },
    rawOutput: null,
    errorMessage: null,
  } as unknown as AgentMiningResult;
  const detected = { repositoryId: 'repo-1', buildFormValues: {} } as never;

  beforeEach(() => {
    vi.mocked(applyAgentPatch).mockReset();
    vi.mocked(applyAgentPatch).mockResolvedValue(applied);
  });

  it('propagates repository deletion without a failed-apply stamp', async () => {
    const gone = new PlanPatchError('repository_gone', 'gone');
    vi.mocked(applyAgentPatch).mockRejectedValue(gone);
    const { db, claims, stamps } = fakeDb();
    await expect(foldCoverageResults(ctx(db), detected, [reply])).rejects.toBe(gone);
    expect(claims).toHaveLength(1);
    expect(stamps).toEqual([]);
  });

  it('retries a conflict with fresh semantic input and the whole claim', async () => {
    vi.mocked(ensureSemanticExpansionResolution).mockClear();
    vi.mocked(applyAgentPatch).mockRejectedValueOnce(new PlanPatchError('conflict', 'raced'));
    const { db, claims, stamps } = fakeDb();
    const ordinalReply = {
      ...reply,
      output: { ops: [{ op: 'upsert', nodeRef: 'n1', ordinal: 2 }] },
    };
    expect((await foldCoverageResults(ctx(db), detected, [ordinalReply])).hadFailure).toBe(false);
    expect(applyAgentPatch).toHaveBeenCalledTimes(2);
    expect(ensureSemanticExpansionResolution).toHaveBeenCalledTimes(2);
    expect(claims).toHaveLength(2);
    expect(stamps).toEqual([]);
  });

  it('fails persistent conflicts by name after the bound without discarding the reply', async () => {
    const conflict = new PlanPatchError('conflict', 'raced');
    vi.mocked(applyAgentPatch).mockRejectedValue(conflict);
    const { db, claims, stamps } = fakeDb();
    await expect(foldCoverageResults(ctx(db), detected, [reply])).rejects.toBe(conflict);
    expect(claims).toHaveLength(3);
    expect(stamps).toEqual([]);
  });

  it('stamps stale caller versions for a later wave without retrying against a fresh read', async () => {
    const conflict = new PlanPatchError('conflict', 'stale caller version');
    vi.mocked(applyAgentPatch).mockRejectedValue(conflict);
    const versioned = {
      ...reply,
      output: { ops: [{ op: 'upsert', nodeRef: 'n1', ordinal: 2, expectedVersion: 1 }] },
    };
    const { db, claims, stamps } = fakeDb();
    expect((await foldCoverageResults(ctx(db), detected, [versioned])).hadFailure).toBe(true);
    expect(claims).toHaveLength(1);
    expect(stamps).toEqual([
      expect.objectContaining({
        values: { errorMessage: 'plan patch not applied: stale caller version' },
        inTransaction: false,
      }),
    ]);
  });

  it('retries a busy coverage fold without discarding its reply', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(applyAgentPatch).mockRejectedValueOnce(new PlanPatchError('busy', 'busy'));
      const { db, stamps } = fakeDb();
      const result = foldCoverageResults(ctx(db), detected, [reply]);
      await vi.runAllTimersAsync();
      expect((await result).hadFailure).toBe(false);
      expect(applyAgentPatch).toHaveBeenCalledTimes(2);
      expect(stamps).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('folds a reply once it has claimed it', async () => {
    const { db } = fakeDb();
    const out = await foldCoverageResults(ctx(db), detected, [reply]);

    expect(vi.mocked(applyAgentPatch)).toHaveBeenCalledTimes(1);
    expect(
      (vi.mocked(applyAgentPatch).mock.calls[0]![0] as { inTransaction?: boolean }).inTransaction,
    ).toBe(true);
    expect(vi.mocked(applyAgentPatch).mock.calls[0]![2]).toMatchObject({
      repositoryLockTimeoutMs: 250,
    });
    expect(out.hadFailure).toBe(false);
  });

  it('notes a thinner reply with the claim that folds it, and counts it a failure', async () => {
    vi.mocked(applyAgentPatch).mockResolvedValue(thinner);
    const { db, stamps } = fakeDb();
    const out = await foldCoverageResults(ctx(db), detected, [reply]);

    expect(out.hadFailure).toBe(true);
    expect(stamps).toEqual([
      expect.objectContaining({
        values: { errorMessage: 'plan patch partially applied: one op' },
        inTransaction: true,
      }),
    ]);
  });

  it('leaves a reply another pass folded, without counting it a failure', async () => {
    const { db, stamps } = fakeDb({ claimedElsewhere: true });
    const out = await foldCoverageResults(ctx(db), detected, [reply]);

    expect(vi.mocked(applyAgentPatch)).not.toHaveBeenCalled();
    expect(out.hadFailure).toBe(false);
    expect(stamps).toEqual([]);
  });
});

describe('plan fold diagnostics', () => {
  class PostgresError extends Error {}
  const value = ['sample', 'plan', 'title'].join(' ');
  const bound = Object.assign(new PostgresError(`write failed for ${value}`), {
    code: '23505',
    parameters: [value],
  });
  const reply = {
    agentId: 'planner',
    status: 'done',
    output: { ops: [{ op: 'upsert', nodeRef: 'self', ordinal: 1 }] },
  } as AgentMiningResult;
  beforeEach(() => {
    vi.mocked(applyAgentPatch).mockReset();
  });
  const buildArgs = {
    detected: { repositoryId: 'repo', mode: 'greenfield' },
    formValues: {},
    agentMiningResults: [reply],
  };

  it.each([
    { kind: 'bound query', error: bound, expected: 'Database operation failed' },
    {
      kind: 'Haive refusal',
      error: new PlanPatchError('invalid', 'A second root is not allowed.'),
      expected: 'A second root is not allowed.',
    },
  ])('stores the right text for a $kind across all three folds', async ({ error, expected }) => {
    const { db, stamps } = fakeDb();
    const context = ctx(db);
    const warn = vi.spyOn(context.logger, 'warn');
    vi.mocked(applyAgentPatch).mockRejectedValue(error);
    await expect.soft(planBuildStep.apply(context, buildArgs as never)).rejects.toMatchObject({
      message: `every plan agent in the wave failed: planner: ${expected}`,
    });
    const output = await planBuildStep.apply(context, {
      ...buildArgs,
      isFinalMiningAttempt: true,
    } as never);
    expect(output).toMatchObject({ failures: [] });
    expect(JSON.stringify(output)).not.toContain(value);
    await foldCoverageResults(context, { repositoryId: 'repo', buildFormValues: {} } as never, [
      reply,
    ]);
    await foldSequenceResults(context, 'repo', [reply]);
    expect(stamps.map(({ values }) => values.errorMessage)).toEqual(
      Array(4).fill(`plan patch not applied: ${expected}`),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(value);
  });

  it.each(['coverage', 'sequence'])(
    'logs only structural fields for a bound %s error',
    async (fold) => {
      const context = ctx(fakeDb().db);
      const warn = vi.spyOn(context.logger, 'warn');
      vi.mocked(applyAgentPatch).mockRejectedValueOnce(bound);
      if (fold === 'coverage')
        await foldCoverageResults(context, { repositoryId: 'repo', buildFormValues: {} } as never, [
          reply,
        ]);
      else await foldSequenceResults(context, 'repo', [reply]);
      expect(warn).toHaveBeenCalledWith(
        { name: 'PostgresError', code: '23505', agentId: reply.agentId },
        expect.any(String),
      );
    },
  );

  it('logs only structural fields when the build failure stamp itself hits a bound error', async () => {
    const { db } = fakeDb();
    const context = ctx(db);
    const warn = vi.spyOn(context.logger, 'warn');
    vi.mocked(applyAgentPatch).mockRejectedValueOnce(new Error('Invalid plan.'));
    vi.spyOn(db, 'update').mockReturnValue({
      set: () => ({
        where: async () => {
          throw bound;
        },
      }),
    } as never);
    await expect(planBuildStep.apply(context, buildArgs as never)).rejects.toThrow('Invalid plan.');
    expect(warn).toHaveBeenCalledWith(
      { name: 'PostgresError', code: '23505', agentId: reply.agentId },
      'could not record apply failure',
    );
  });
});
