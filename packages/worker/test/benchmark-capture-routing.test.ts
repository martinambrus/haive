import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * step-runner.ts names an unrelated optional observer parameter `capturePreparedDispatch`; it is
 * not the function. claim-dispatch.ts and claim-notice-pass.ts read that same parameter only to keep
 * captured runs out of cross-task claims.
 */
const ALLOWED: Record<string, string[]> = {
  capturePreparedDispatch: [
    'benchmark/capture.ts',
    'benchmark/prepare-unit.ts',
    'step-engine/claim-dispatch.ts',
    'step-engine/claim-notice-pass.ts',
    'step-engine/step-runner.ts',
  ],
  captureBenchmarkUnit: ['benchmark/prepare-unit.ts', 'benchmark/capture-controller.ts'],
};

async function sources(dir: string, base = dir): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sources(full, base)));
    else if (entry.name.endsWith('.ts')) found.push(path.relative(base, full));
  }
  return found;
}

/** Every `root`-relative file that names a guarded identifier it is not allowed to name. */
export async function routingViolations(root: string): Promise<string[]> {
  const violations: string[] = [];
  for (const rel of await sources(root)) {
    const text = await readFile(path.join(root, rel), 'utf8');
    for (const [identifier, allowed] of Object.entries(ALLOWED))
      if (new RegExp(`\\b${identifier}\\b`).test(text) && !allowed.includes(rel))
        violations.push(`${rel}: ${identifier}`);
  }
  return violations.sort();
}

describe('capture routing', () => {
  it('reaches capturePreparedDispatch only through captureBenchmarkUnit', async () => {
    const src = path.resolve(import.meta.dirname, '../src');
    expect(await routingViolations(src)).toEqual([]);
    const text = (rel: string) => readFile(path.join(src, rel), 'utf8');
    expect(await text('benchmark/capture.ts')).toMatch(/\bcapturePreparedDispatch\b/);
    expect(await text('benchmark/prepare-unit.ts')).toMatch(/\bcapturePreparedDispatch\b/);
    expect(await text('benchmark/capture-controller.ts')).toMatch(/\bcaptureBenchmarkUnit\b/);
    // The one allowed outsider only shares the name; without a benchmark import it cannot reach the function.
    expect(await text('step-engine/step-runner.ts')).not.toMatch(/benchmark\//);
  });

  it('flags a file that bypasses captureBenchmarkUnit', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'routing-'));
    try {
      await mkdir(path.join(root, 'benchmark'), { recursive: true });
      await writeFile(
        path.join(root, 'benchmark/capture.ts'),
        'export function capturePreparedDispatch() {}',
      );
      await writeFile(
        path.join(root, 'benchmark/prepare-unit.ts'),
        'capturePreparedDispatch(); export function captureBenchmarkUnit() {}',
      );
      await writeFile(
        path.join(root, 'benchmark/capture-controller.ts'),
        'captureBenchmarkUnit();',
      );
      expect(await routingViolations(root)).toEqual([]);
      await writeFile(path.join(root, 'benchmark/rogue.ts'), 'capturePreparedDispatch();');
      await writeFile(path.join(root, 'benchmark/other.ts'), 'captureBenchmarkUnit();');
      expect(await routingViolations(root)).toEqual([
        'benchmark/other.ts: captureBenchmarkUnit',
        'benchmark/rogue.ts: capturePreparedDispatch',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
