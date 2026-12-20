import { describe, expect, it, vi } from 'vitest';
import { sprintPlanSchema } from '../src/schemas/dag.js';
import {
  claimPlanningUnits,
  deriveClaimDependencies,
  recordClaimDependencies,
  MAX_CLAIM_DEPENDENCY_FILES,
} from '../src/task-claim-dependencies.js';

const plan = sprintPlanSchema.parse({
  mode: 'dag',
  issues: [
    { id: 'A', title: 'A', estimated_files: ['src/a.ts', 'pnpm-lock.yaml'] },
    { id: 'B', title: 'B', depends_on: ['A'], estimated_files: ['src/b.ts'] },
  ],
  levels: [['A'], ['B']],
});
const waiter = '2026-12-20 12:00:00.123456';
const holders = [
  {
    taskId: 'earlier-1',
    claimedAt: '2026-12-20 12:00:00.123454',
    expectedFiles: ['src/a.ts'],
    actualFiles: ['src/b.ts'],
  },
  {
    taskId: 'earlier-2',
    claimedAt: '2026-12-20 12:00:00.123455',
    expectedFiles: ['src/a.ts'],
    actualFiles: [],
  },
  { taskId: 'equal', claimedAt: waiter, expectedFiles: ['src/a.ts'], actualFiles: [] },
  {
    taskId: 'later',
    claimedAt: '2026-12-20 12:00:00.123457',
    expectedFiles: ['src/b.ts'],
    actualFiles: [],
  },
  {
    taskId: 'component-only',
    claimedAt: '2026-12-20 12:00:00.123453',
    expectedFiles: ['other.ts'],
    actualFiles: [],
    componentIds: ['shared'],
  },
];
describe('deterministic external dependencies', () => {
  it('keeps every strictly earlier holder per unit, at microsecond precision, leaving internal dependencies untouched', () => {
    const before = JSON.stringify(plan);
    const edges = deriveClaimDependencies(claimPlanningUnits(plan, 'dag'), waiter, holders, []);
    expect(edges.map((e) => [e.unitKind, e.unitKey, e.holderTaskId, e.overlapFiles])).toEqual([
      ['dag_issue', 'A', 'earlier-1', ['src/a.ts']],
      ['dag_issue', 'A', 'earlier-2', ['src/a.ts']],
      ['dag_issue', 'B', 'earlier-1', ['src/b.ts']],
    ]);
    expect(JSON.stringify(plan)).toBe(before);
    expect(
      new Set(edges.filter((e) => e.holderTaskId === 'earlier-1').map((e) => e.holderClaimedAt))
        .size,
    ).toBe(1);
  });
  it('uses the union for override-to-single and top-level hints for native single', () => {
    const units = claimPlanningUnits(plan, 'single');
    expect(units).toEqual([
      {
        kind: 'single',
        key: 'spec',
        files: ['pnpm-lock.yaml', 'src/a.ts', 'src/b.ts'],
        incomplete: false,
      },
    ]);
    expect(deriveClaimDependencies(units, waiter, holders, []).map((e) => e.unitKey)).toEqual([
      'spec',
      'spec',
    ]);
    expect(
      claimPlanningUnits(
        sprintPlanSchema.parse({ mode: 'single', estimated_files: ['x.ts', null, 4, '../escape'] }),
        'single',
      )[0]?.files,
    ).toEqual(['x.ts']);
  });
  it('caps overlap_files, skips malformed hints, and excludes hotspots and component-only peers', () => {
    expect(MAX_CLAIM_DEPENDENCY_FILES).toBe(200);
    const units = claimPlanningUnits(
      {
        mode: 'single',
        estimated_files: [null, 4, 'src/a.ts', 'src/b.ts', 'pnpm-lock.yaml'],
      } as never,
      'single',
    );
    expect(deriveClaimDependencies(units, waiter, holders, ['src/a.ts'], 1)).toMatchObject([
      { holderTaskId: 'earlier-1', overlapFiles: ['src/b.ts'] },
    ]);
    expect(
      claimPlanningUnits(sprintPlanSchema.parse({ mode: 'single' }), 'single')[0]?.incomplete,
    ).toBe(true);
  });
});

describe('recorded holder coverage', () => {
  it.each(['complete', 'expected', 'actual'] as const)(
    'reports %s holder lists even when no dependency overlaps',
    async (coverage) => {
      const holder = {
        ...holders[0],
        expectedFiles: ['unrelated.ts'],
        actualFiles: [],
        expectedFilesTruncated: coverage === 'expected',
        actualFilesTruncated: coverage === 'actual',
      };
      const query: any = {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        orderBy: async () => [holder],
        then: (resolve: (value: unknown) => void) => resolve([{ claimedAt: waiter }]),
      };
      const tx = {
        select: () => query,
        update: () => ({ set: () => ({ where: async () => {} }) }),
        insert: vi.fn(),
      };
      const coverageResult = await recordClaimDependencies(
        tx as never,
        'waiter',
        'repository',
        {
          version: 1,
          planningGeneration: 'generation',
          sourceGeneration: 0,
          state: 'unverified',
          claimWritten: true,
          units: claimPlanningUnits(plan, 'dag'),
        },
        [],
      );
      expect(coverageResult).toEqual({ incomplete: coverage !== 'complete' });
      expect(tx.insert).not.toHaveBeenCalled();
    },
  );
});
