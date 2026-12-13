import { describe, expect, it } from 'vitest';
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
