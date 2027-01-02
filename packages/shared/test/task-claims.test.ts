import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { configService } from '../src/config/config.service.js';
import { CLAIM_OVERLAP_EVENT, writeTaskClaim } from '../src/task-claims.js';

vi.mock('../src/task-claim-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/task-claim-paths.js')>();
  return { ...actual, claimOverlap: vi.fn(actual.claimOverlap) };
});
afterEach(() => vi.restoreAllMocks());
import {
  normalizeClaimPaths,
  claimOverlap,
  isClaimHotspot,
  claimHotspotsSchema,
  createClaimHotspotsSchema,
  CLAIM_HOTSPOT_LIMITS,
  MAX_TASK_CLAIM_FILES,
  boundClaimPaths,
} from '../src/task-claim-paths.js';
import { sprintPlanSchema } from '../src/schemas/dag.js';

describe('claim file policy', () => {
  it('normalizes repository-relative POSIX paths once and rejects escapes', () => {
    expect(
      normalizeClaimPaths([
        './src/a.ts',
        'src\\a.ts',
        'src/x/../b.ts',
        '../escape',
        '/abs',
        'C:\\abs',
        'x\nsecret',
      ]),
    ).toEqual(['src/a.ts', 'src/b.ts']);
  });
  it('ignores default lockfiles/changelogs and exact repository hotspots', () => {
    for (const path of ['pnpm-lock.yaml', 'pkg/Cargo.lock', 'CHANGELOG.md', 'docs/changelog.rst'])
      expect(isClaimHotspot(path, [])).toBe(true);
    expect(
      claimOverlap(
        ['pnpm-lock.yaml', 'src/generated.ts'],
        ['pnpm-lock.yaml', 'src/generated.ts'],
        ['src/generated.ts'],
      ),
    ).toEqual([]);
    expect(claimOverlap(['index.ts'], ['index.ts'], [])).toEqual(['index.ts']);
  });
  it('keeps old single plans parseable and accepts expected files', () => {
    expect(sprintPlanSchema.parse({ mode: 'single' }).estimated_files).toBeUndefined();
    expect(
      sprintPlanSchema.parse({ mode: 'single', estimated_files: ['src/a.ts'] }).estimated_files,
    ).toEqual(['src/a.ts']);
  });
  it.each([null, [1], ['src/a.ts']])(
    'tolerates optional file hints %j in either planning mode',
    (estimated_files) => {
      for (const mode of ['single', 'dag']) {
        const plan = { mode, estimated_files, issues: [{ id: 'A', title: 'A' }], levels: [['A']] };
        const result = sprintPlanSchema.safeParse(plan);
        expect(result.success).toBe(true);
        if (result.success)
          expect(result.data).toMatchObject({ mode, issues: [{ id: 'A' }], levels: [['A']] });
      }
    },
  );
  it.each(['single', 'dag'])('keeps string file hints from a mixed list in %s mode', (mode) => {
    expect(
      sprintPlanSchema.parse({ mode, estimated_files: ['a.ts', null, 1] }).estimated_files,
    ).toEqual(['a.ts']);
  });
  it('exempts prose changelogs while source files remain claimable', () => {
    for (const path of [
      'CHANGELOG',
      'CHANGELOG.md',
      'changelog.mdx',
      'docs/changelog.rst',
      'CHANGELOG-2026.txt',
    ])
      expect(isClaimHotspot(path, [])).toBe(true);
    for (const path of [
      'src/changelog.ts',
      'Changelog.php',
      'changelog.test.ts',
      'changelog.md.ts',
    ])
      expect(claimOverlap([path], [path], [])).toEqual([path]);
  });
  it('bounds normalized file sets and marks only omitted unique paths', () => {
    expect(MAX_TASK_CLAIM_FILES).toBe(200);
    expect(boundClaimPaths(['b.ts', './a.ts', 'a.ts'], 2)).toEqual({
      files: ['a.ts', 'b.ts'],
      truncated: false,
    });
    expect(boundClaimPaths(['b.ts', 'a.ts', 'c.ts'], 2)).toEqual({
      files: ['a.ts', 'b.ts'],
      truncated: true,
    });
  });
});

it('validates repository hotspot settings and rejects absolute or escaping input', () => {
  expect(claimHotspotsSchema.parse([' ./src/a.ts ', 'src/a.ts'])).toEqual(['src/a.ts']);
  for (const path of ['../escape', '/absolute', 'x\nsecret'])
    expect(claimHotspotsSchema.safeParse([path]).success).toBe(false);
});

it('enforces hotspot bounds with small injectable limits', () => {
  expect(CLAIM_HOTSPOT_LIMITS).toEqual({ maxPaths: 256, maxPathLength: 1024 });
  const schema = createClaimHotspotsSchema({ maxPaths: 2, maxPathLength: 8 });
  expect(schema.safeParse(['a.ts', 'b.ts']).success).toBe(true);
  expect(schema.safeParse(['a.ts', 'b.ts', 'c.ts']).success).toBe(false);
  expect(schema.safeParse(['long-file.ts']).success).toBe(false);
});

describe('claim mutation overlap scope', () => {
  const row = (index: number) => ({
    taskId: randomUUID(),
    userId: randomUUID(),
    title: `task ${index}`,
    expectedFiles: ['shared.ts', `file-${index}.ts`],
    actualFiles: [] as string[],
    expectedFilesTruncated: false,
    actualFilesTruncated: false,
    componentIds: [],
  });
  async function mutate(
    rows: ReturnType<typeof row>[],
    index: number,
    taskId: string = rows[index]!.taskId,
  ) {
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    const events: unknown[] = [];
    const query = {
      taskClaims: { findFirst: async () => rows[index] },
      tasks: { findFirst: async () => ({ repositoryId: randomUUID(), type: 'workflow' }) },
    };
    const tx = {
      query,
      execute: async () => [],
      select: () => ({
        from: () => ({
          where: () => ({ for: async () => [{ hotspots: [] }] }),
          innerJoin: () => ({ where: () => ({ orderBy: async () => rows }) }),
        }),
      }),
      insert: () => ({
        values: (value: unknown) => ({
          onConflictDoUpdate: async () => {},
          onConflictDoNothing: async () => {
            events.push(value);
          },
        }),
      }),
    };
    const db = { query, transaction: async (run: (tx: unknown) => unknown) => run(tx) };
    vi.mocked(claimOverlap).mockClear();
    await writeTaskClaim(db as unknown as Database, {
      taskId,
      expectedFiles: [],
      componentIds: [],
    });
    return events;
  }
  it.each([3, 7])(
    'compares only n-1 pairs for each position among %i live claims',
    async (count) => {
      const rows = Array.from({ length: count }, (_, i) => row(i));
      for (const index of [0, Math.floor(count / 2), count - 1]) {
        await mutate(rows, index);
        expect(claimOverlap).toHaveBeenCalledTimes(count - 1);
      }
    },
  );
  it('recognizes an uppercase task id as the same mutation', async () => {
    const rows = [row(0), row(1), row(2)];
    await mutate(rows, 1, rows[1]!.taskId.toUpperCase());
    expect(claimOverlap).toHaveBeenCalledTimes(2);
  });
  it('does not compare peers when the mutated claim is no longer live', async () => {
    expect(await mutate([row(0), row(1), row(2)], 0, randomUUID())).toEqual([]);
    expect(claimOverlap).not.toHaveBeenCalled();
  });
  it('preserves the legacy three-claim event ids, payload and later-task direction', async () => {
    const rows = [row(0), row(1), row(2)];
    rows[0]!.expectedFiles = ['a.ts'];
    rows[0]!.actualFiles = ['b.ts'];
    rows[1]!.expectedFiles = ['a.ts', 'b.ts'];
    rows[1]!.actualFiles = ['c.ts'];
    rows[2]!.expectedFiles = ['b.ts', 'c.ts'];
    const legacy = (later: number, earlier: number, files: string[]) => {
      const hex = createHash('sha256')
        .update(
          JSON.stringify([CLAIM_OVERLAP_EVENT, rows[later]!.taskId, rows[earlier]!.taskId, files]),
        )
        .digest('hex');
      return {
        id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
        taskId: rows[later]!.taskId,
        eventType: CLAIM_OVERLAP_EVENT,
        payload: { version: 1, files, readOnly: true },
      };
    };
    // These are the exact pairs the legacy all-pairs pass records in this fixture.
    const expected = [
      legacy(1, 0, ['a.ts', 'b.ts']),
      legacy(2, 0, ['b.ts']),
      legacy(2, 1, ['b.ts', 'c.ts']),
    ];
    const emitted = new Map<string, unknown>();
    for (const index of [0, 1, 2]) {
      for (const event of await mutate(rows, index)) {
        const value = event as { id: string };
        emitted.set(value.id, value);
      }
    }
    expect([...emitted.values()]).toEqual(expected);
  });
});
