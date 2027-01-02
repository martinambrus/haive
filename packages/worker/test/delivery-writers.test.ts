import { describe, expect, it, vi } from 'vitest';
import {
  recordInvocationPurpose,
  snapshotWriters,
  writingPurpose,
} from '../src/step-engine/delivery-writers.js';

const run = (id: string, served: string | null = 'm1', role = 'implementation') => ({
  invocationId: id,
  taskStepId: 'step-row',
  stepId: '07-phase-2-implement',
  generation: 2,
  round: 1,
  identity: { served, source: 'stream-json', match: 'exact' },
  purpose: {
    invocationId: id,
    taskStepId: 'step-row',
    stepId: '07-phase-2-implement',
    generation: 2,
    round: 1,
    issueId: null,
    role,
    providerId: 'deleted-provider',
    cliName: 'codex',
  },
});

describe('delivery authors', () => {
  it('one coder and another-model reviewer is pure', () => {
    const result = snapshotWriters([run('coder'), run('review', 'other', 'read_only')]);
    expect(result.attribution).toBe('pure');
    expect(result.writers.map((w) => w.invocationId)).toEqual(['coder']);
  });
  it('two writing models are mixed', () => {
    expect(snapshotWriters([run('a'), run('b', 'm2')]).attribution).toBe('mixed');
  });
  it('retains failed and superseded authors and provider snapshots', () => {
    // Production selects identity and purpose for every started pass; status is not selected.
    const result = snapshotWriters([run('failed'), run('superseded')]);
    expect(result.attribution).toBe('pure');
    expect(result.writers.map((w) => w.invocationId)).toEqual(['failed', 'superseded']);
    expect(result.writers).toMatchObject([
      {
        invocationId: 'failed',
        providerId: 'deleted-provider',
        cliName: 'codex',
        generation: 2,
        round: 1,
        served: 'm1',
      },
      expect.objectContaining({ invocationId: 'superseded', served: 'm1' }),
    ]);
  });
  it('null served model remains not recorded, even with requested and billed identities', () => {
    const identity = {
      served: null,
      requested: 'asked-model',
      billed: ['billed-model'],
      source: 'stream-json',
      match: 'exact',
    };
    const result = snapshotWriters([{ ...run('a', null), identity }]);
    expect(result.attribution).toBe('not_recorded');
    expect(result.writers[0]!.served).toBeNull();
  });
  it('counts DAG repair coders and merge fixers as authors', () => {
    expect(
      snapshotWriters([
        run('repair', 'm1', 'dag_coder_repair'),
        run('merge', 'm2', 'dag_merge_fixer'),
      ]).writers.map((w) => w.invocationId),
    ).toEqual(['repair', 'merge']);
  });
  it('an unclassified writing pass prevents pure attribution', () => {
    expect(snapshotWriters([run('a'), { ...run('unknown'), purpose: null }]).attribution).toBe(
      'unclassified',
    );
  });
  it('uses structural capabilities and roles', () => {
    expect(writingPurpose(true, 'validator')).toBe('read_only');
    expect(writingPurpose(true, 'tester')).toBe('read_only');
    expect(writingPurpose(true, 'fixer')).toBe('repair');
    expect(writingPurpose(true, 'simplifier')).toBe('simplifier');
    expect(writingPurpose(true, 'fixup')).toBe('simplifier_fixup');
    expect(writingPurpose(false, 'reviewer')).toBe('read_only');
  });
});

it('purpose retention failure is observational and emits safe diagnostics', async () => {
  const logger = { warn: vi.fn() };
  const db = {
    insert: () => {
      throw new Error('unavailable');
    },
  };
  await expect(
    recordInvocationPurpose(db as never, 't', run('a').purpose as never, logger),
  ).resolves.toBeUndefined();
  expect(logger.warn).toHaveBeenCalledOnce();
});

it('replays purpose retention with one distinct event identity, separate from repair consumption', async () => {
  const values = vi.fn((_row: Record<string, unknown>) => ({
    onConflictDoNothing: async () => undefined,
  }));
  const db = { insert: () => ({ values }) };
  const purpose = { ...run('12345678-1234-1234-1234-123456789abc').purpose };
  const logger = { warn: vi.fn() };
  await recordInvocationPurpose(db as never, 't', purpose as never, logger);
  await recordInvocationPurpose(db as never, 't', purpose as never, logger);
  expect(values.mock.calls[0]).toEqual(values.mock.calls[1]);
  expect(values).toHaveBeenCalledWith(
    expect.objectContaining({
      id: expect.not.stringContaining(purpose.invocationId),
      payload: purpose,
    }),
  );
});
