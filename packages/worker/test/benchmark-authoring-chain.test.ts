import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { IMPLEMENT_UNIT, bench, cleanAuthoring } from './support/benchmark-authoring-kit.js';
import { canaryWorld, cleanCanary } from './support/benchmark-canary-world.js';

afterEach(() => {
  cleanCanary();
  cleanAuthoring();
});

// The two authoring commands meet in one pack: what `key-verification` writes is what `verify-canary` reads.
describe('key-verification, then verify-canary', () => {
  it('a pack with no section is refused, the pack key-verification writes passes the canary', async () => {
    const w = await canaryWorld({ section: 'missing' });
    const unit = ['--unit', IMPLEMENT_UNIT, '--vendor-dir', w.vendorDir];

    const before = await bench(['verify-canary', '--pack', w.packDir, ...unit], w.deps);
    expect(before.code).toBe(3);
    expect(before.raw).toEqual([
      JSON.stringify({ result: 'refused', code: 'verification_missing' }),
    ]);

    const sectionFile = path.join(w.root, 'section.json');
    await writeFile(sectionFile, JSON.stringify(w.section));
    const out = path.join(w.root, 'out');
    const argvNoAuthor = [
      'key-verification',
      '--pack',
      w.packDir,
      '--section',
      sectionFile,
      '--out',
      out,
    ];
    expect((await bench(argvNoAuthor, w.deps)).code).toBe(2); // --author is required

    const done = await bench([...argvNoAuthor, '--author', 'chain-author'], w.deps);
    expect(done.code).toBe(0);
    expect(done.lines[0]).toMatchObject({ result: 'written', packId: w.pack.manifest.packId });

    const after = await bench(['verify-canary', '--pack', out, ...unit], w.deps);
    expect(after.code).toBe(0);
    expect(after.lines).toEqual([
      expect.objectContaining({
        result: 'canary',
        ok: true,
        canary: expect.objectContaining({ status: 'passed', reason: null }),
        candidate: expect.objectContaining({ status: 'ok', passesAll: false }),
        cleanup: 'verified',
      }),
    ]);
  });
});
