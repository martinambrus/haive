import { readdir } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanAuthoring, hashTree, workspace } from './support/benchmark-authoring-kit.js';
import { canaryWorld, cleanCanary } from './support/benchmark-canary-world.js';

afterEach(() => {
  cleanCanary();
  cleanAuthoring();
});

describe('authoring refusal details', () => {
  it.each([
    ['invalid_plan', { schemaVersion: 2 }],
    ['unsafe_path', { runner: 'tests/run.php' }],
  ] as const)('key-verification prints only the fixed plan detail %s', async (detail, patch) => {
    const ws = await workspace({
      edit: (section) => ({ ...section, plan: { ...section.plan, ...patch } }),
    });
    const before = await hashTree(ws.root);
    const got = await ws.run();
    expect(got.code).toBe(3);
    expect(got.raw).toEqual([
      JSON.stringify({ result: 'refused', code: 'verification_invalid', detail }),
    ]);
    expect(got.err).toEqual([]);
    expect(await hashTree(ws.root)).toBe(before);
  });

  it('verify-canary prints only the fixed plan detail before Docker access', async () => {
    const w = await canaryWorld({ section: 'invalid', marked: true });
    const got = await w.run();
    expect(got.code).toBe(3);
    expect(got.raw).toEqual([
      JSON.stringify({
        result: 'refused',
        code: 'verification_invalid',
        detail: 'invalid_plan',
      }),
    ]);
    expect(got.err).toEqual([]);
    expect(w.fake.calls).toEqual([]);
    expect(w.restoreCalls).toEqual([]);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  });

  it('omits detail on a refusal that has none', async () => {
    const w = await canaryWorld({ section: 'missing' });
    const got = await w.run();
    expect(got.code).toBe(3);
    expect(got.raw).toEqual([JSON.stringify({ result: 'refused', code: 'verification_missing' })]);
    expect(got.err).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });
});
