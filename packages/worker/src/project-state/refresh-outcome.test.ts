import { beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { resyncHaiveProjections } from './set-aside.js';
import {
  refreshProjectState,
  refreshProjectStateOutcome,
  sweepDirtyProjectStates,
  type ProjectStateSweepOutcome,
} from './refresh.js';

const mocks = vi.hoisted(() => ({
  missing: vi.fn(),
  operation: vi.fn(),
  recover: vi.fn(),
  sync: vi.fn(),
  write: vi.fn(),
}));
vi.mock('../repo/checkout-head.js', () => ({ checkoutMissing: mocks.missing }));
vi.mock('../repo/git-operation.js', async (original) => ({
  ...(await original<object>()),
  gitOperationInProgress: mocks.operation,
}));
vi.mock('./sync.js', () => ({ syncProjectStateFromCheckout: mocks.sync }));
vi.mock('./write.js', async (original) => ({
  ...(await original<object>()),
  recoverProjectStateWrite: mocks.recover,
  writeProjectStateColumn: mocks.write,
}));
vi.mock('../plan/sync-checkout.js', () => ({ syncPlanFromCheckout: async () => undefined }));
const context = {
  projectInfo: {},
  framework: null,
  acceptedAgentIds: [],
  customAgentSpecs: [],
  lspLanguages: [],
  rtkChoiceRecorded: false,
  cliTargets: [],
};
const db = () => {
  const rows = [
    { storagePath: '/fixture', localPath: null, renderContext: context, onboardingResetAt: null },
  ];
  const query = { from: () => query, where: () => query, limit: async () => rows };
  return {
    select: () => query,
    update: () => ({ set: () => ({ where: async () => [] }) }),
  } as unknown as Database;
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.missing.mockResolvedValue(false);
  mocks.operation.mockResolvedValue(false);
  mocks.sync.mockResolvedValue({ outcome: 'synced' });
});
describe('refreshProjectStateOutcome', () => {
  it('distinguishes a missing checkout from a Git operation, without starting recovery', async () => {
    mocks.missing.mockResolvedValue(true);
    expect(await refreshProjectStateOutcome(db(), 'repo')).toEqual({ outcome: 'missing' });
    mocks.missing.mockResolvedValue(false);
    mocks.operation.mockResolvedValue(true);
    expect(await refreshProjectStateOutcome(db(), 'repo')).toEqual({
      outcome: 'held',
      reason: 'git_operation',
    });
    expect(mocks.recover).not.toHaveBeenCalled();
  });
  it.each(['held', 'refused', 'deferred', 'superseded'] as const)(
    'reports sync %s without writing',
    async (outcome) => {
      mocks.sync.mockResolvedValue({ outcome, reason: 'diagnostic only' });
      const result = await refreshProjectStateOutcome(db(), 'repo');
      expect(result).toEqual(
        outcome === 'held'
          ? { outcome: 'held', reason: 'sync', detail: 'diagnostic only' }
          : outcome === 'deferred'
            ? { outcome: 'held', reason: 'checkout' }
            : outcome === 'refused'
              ? { outcome: 'refused', reason: 'record' }
              : { outcome: 'superseded' },
      );
      expect(mocks.write).not.toHaveBeenCalled();
      expect(await refreshProjectState(db(), 'repo')).toBe(false);
    },
  );
  it('keeps the boolean caller contract and reports a completed write', async () => {
    expect(await refreshProjectStateOutcome(db(), 'repo')).toEqual({ outcome: 'written' });
    expect(await refreshProjectState(db(), 'repo')).toBe(true);
    expect(mocks.write).toHaveBeenCalledTimes(2);
  });
});

it.each(['recovery', 'checkout', 'moved', 'unknown'] as const)(
  'reports recovery %s',
  async (site) => {
    const { ProjectStateRecoveryHeldError, ProjectStateCheckoutHeldError, ProjectStateMovedError } =
      await import('./write.js');
    const err =
      site === 'recovery'
        ? new ProjectStateRecoveryHeldError('held')
        : site === 'checkout'
          ? new ProjectStateCheckoutHeldError()
          : site === 'moved'
            ? new ProjectStateMovedError()
            : new Error('failure');
    mocks.recover.mockRejectedValue(err);
    const result = refreshProjectStateOutcome(db(), 'repo');
    if (site === 'unknown') await expect(result).rejects.toBe(err);
    else
      expect(await result).toEqual(
        site === 'moved' ? { outcome: 'superseded' } : { outcome: 'held', reason: site },
      );
    expect(mocks.sync).not.toHaveBeenCalled();
  },
);
it.each(['checkout', 'moved', 'unknown'] as const)('reports write %s', async (site) => {
  const { ProjectStateCheckoutHeldError, ProjectStateMovedError } = await import('./write.js');
  const err =
    site === 'checkout'
      ? new ProjectStateCheckoutHeldError()
      : site === 'moved'
        ? new ProjectStateMovedError()
        : new Error('failure');
  mocks.write.mockRejectedValue(err);
  const result = refreshProjectStateOutcome(db(), 'repo');
  if (site === 'unknown') await expect(result).rejects.toBe(err);
  else
    expect(await result).toEqual(
      site === 'moved' ? { outcome: 'superseded' } : { outcome: 'held', reason: site },
    );
});
it('surfaces the stable writer blockage', async () => {
  mocks.write.mockResolvedValue({
    written: [],
    removed: [],
    blocked: { code: 'unowned_malformed_rtk', file: '.haive-data/state/settings/rtk-enabled.json' },
  });
  expect(await refreshProjectStateOutcome(db(), 'repo')).toEqual({
    outcome: 'blocked',
    code: 'unowned_malformed_rtk',
    file: '.haive-data/state/settings/rtk-enabled.json',
  });
  expect(await refreshProjectState(db(), 'repo')).toBe(true);
});
it('settles a resync when an unowned malformed RTK unit blocks only its writer', async () => {
  const fake = createFakeDb({
    repositories: schema.repositories,
    projectStateOutbox: schema.projectStateOutbox,
    planMirrorState: schema.planMirrorState,
  });
  fake.insert(schema.repositories, {
    id: '00000000-0000-4000-8000-000000000001',
    storagePath: '/fixture',
    renderContext: context,
  });
  fake.insert(schema.projectStateOutbox, {
    repositoryId: '00000000-0000-4000-8000-000000000001',
    revision: 2,
    writtenRevision: 1,
  });
  mocks.write.mockResolvedValue({
    written: [],
    removed: [],
    blocked: { code: 'unowned_malformed_rtk', file: '.haive-data/state/settings/rtk-enabled.json' },
  });
  expect(
    await resyncHaiveProjections(
      fake.db as unknown as Database,
      '00000000-0000-4000-8000-000000000001',
      '/fixture',
    ),
  ).toBe(true);
  expect(mocks.write).toHaveBeenCalledOnce();
});
it.each(['write_pending', 'git_operation'] as const)(
  'carries the sync hold code %s',
  async (code) => {
    mocks.sync.mockResolvedValue({ outcome: 'held', code });
    expect(await refreshProjectStateOutcome(db(), 'repo')).toEqual({
      outcome: 'held',
      reason: 'sync',
      code,
    });
  },
);
it.each([
  undefined,
  { storagePath: null },
  { storagePath: '/fixture', renderContext: null },
  { storagePath: '/fixture', renderContext: { invalid: true } },
])('reports missing path/context %j', async (row) => {
  const rows = row ? [row] : [];
  const query = { from: () => query, where: () => query, limit: async () => rows };
  const fixture = { ...db(), select: () => query } as unknown as Database;
  expect(await refreshProjectStateOutcome(fixture, 'repo')).toEqual(
    row?.renderContext ? { outcome: 'refused', reason: 'context' } : { outcome: 'absent' },
  );
  expect(mocks.write).not.toHaveBeenCalled();
});

it.each(['written', 'held', 'blocked', 'error'] as const)(
  'captures the actual sweep %s result without retrying it',
  async (outcome) => {
    const id = '00000000-0000-4000-8000-000000000001';
    const query = {
      from: () => query,
      innerJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: async () => [{ repositoryId: id }],
    };
    const fixture = {
      ...db(),
      select: vi.fn().mockReturnValueOnce(query).mockImplementation(db().select),
    } as unknown as Database;
    if (outcome === 'held')
      mocks.sync.mockResolvedValue({
        outcome: 'held',
        code: 'write_pending',
        reason: 'an interrupted project state write awaits recovery',
      });
    if (outcome === 'blocked')
      mocks.write.mockResolvedValue({
        blocked: {
          code: 'unowned_malformed_rtk',
          file: '.haive-data/state/settings/rtk-enabled.json',
        },
      });
    if (outcome === 'error') mocks.recover.mockRejectedValue(new Error('recovery failed'));
    const outcomes = new Map<string, ProjectStateSweepOutcome>();
    expect(await sweepDirtyProjectStates(fixture, outcomes)).toBe(
      outcome === 'written' || outcome === 'blocked' ? 1 : 0,
    );
    expect(outcomes.get(id)).toMatchObject({ outcome });
    if (outcome === 'held')
      expect(outcomes.get(id)).toMatchObject({
        reason: 'sync',
        code: 'write_pending',
        detail: 'an interrupted project state write awaits recovery',
      });
    expect(mocks.recover).toHaveBeenCalledOnce();
    expect(mocks.sync).toHaveBeenCalledTimes(outcome === 'error' ? 0 : 1);
  },
);
it('maps a sync held by the checkout policy to a checkout hold and records why', async () => {
  mocks.sync.mockResolvedValue({ outcome: 'held', code: 'checkout_unavailable' });
  const sets: Record<string, unknown>[] = [];
  const base = db() as unknown as { select: unknown };
  const recording = {
    select: base.select,
    update: () => ({
      set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: async () => [] };
      },
    }),
  } as unknown as Database;

  const result = await refreshProjectStateOutcome(recording, 'repo');

  expect(result).toEqual({ outcome: 'held', reason: 'checkout' });
  expect(mocks.write).not.toHaveBeenCalled();
  const reasons = sets.map((values) => values.lastError);
  expect(reasons).toHaveLength(1);
  expect(typeof reasons[0]).toBe('string');
  expect((reasons[0] as string).length).toBeGreaterThan(0);
});
