import { readdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import ts from 'typescript';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { applyMutationManifest, snapshotTree } from '../src/benchmark/mutation.js';
import { restoreBaseFromPack } from '../src/benchmark/pack-restore.js';
import { ReplayRefusal } from '../src/benchmark/replay.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import {
  blobReader,
  buildOracle,
  buildPack,
  buildRestoreFixture,
  keySha,
  type Oracle,
  type PackOptions,
  type RestoreFixture,
} from './support/benchmark-pack-restore-fixture.js';

let fx: RestoreFixture;
let oracle: Oracle;
beforeAll(async () => {
  fx = await buildRestoreFixture();
  oracle = await buildOracle();
});
afterAll(async () => {
  await fx.dispose();
  await oracle.dispose();
});
afterEach(removeTempDirs);

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err instanceof ReplayRefusal ? err.code : `other:${String(err)}`;
  }
  return 'none';
};

describe('restoreBaseFromPack', () => {
  it('U1 restores exactly the oracle base and releases its scratch', async () => {
    const parent = tempDir('bench-restore-parent-');
    const pack = buildPack(fx);
    const a = await restoreBaseFromPack(pack, 'implement-a', parent);
    const b = await restoreBaseFromPack(pack, 'implement-a', parent);
    try {
      expect(a.anchor).not.toBe(b.anchor);
      expect(a.directory).toMatch(/^replay-[0-9a-f-]{36}$/);
      expect((await snapshotTree(a.anchor)).hash).toBe(oracle.baseHash);
      await writeFile(path.join(a.anchor, 'scratch-only.txt'), 'only in a');
      expect((await snapshotTree(b.anchor)).hash).toBe(oracle.baseHash);
    } finally {
      await a.release();
      await b.release();
    }
    expect(readdirSync(parent)).toEqual([]);

    const c = await restoreBaseFromPack(pack, 'implement-a', parent);
    try {
      const after = await applyMutationManifest(c.anchor, oracle.manifest, blobReader(oracle));
      expect(after.hash).toBe(oracle.resultHash);
    } finally {
      await c.release();
    }
    expect(readdirSync(parent)).toEqual([]);
  });

  const refusals: [string, PackOptions, string?][] = [
    ['bundle bytes flipped', { flipBundle: true }],
    ['packfile byte flipped and re-pinned', { repinFlippedPackfile: true }],
    ['state object tampered', { tamperState: true }],
    ['state gitTree altered', { stateGitTree: 'c'.repeat(40) }],
    ['state initial commit differs', { stateInitialCommit: 'd'.repeat(40) }],
    ['pinned tree the bundle does not hold', { pinnedTree: 'c'.repeat(40) }],
    ['pinned commit the bundle does not hold', { pinnedCommit: 'd'.repeat(40) }],
    ['unit absent from the state', { dropUnit: 'implement-a' }],
    ['state without a review unit', { dropUnit: 'peer-review-c' }],
    ['inputs.files disagree with the bundle tree', { filesDisagree: true }],
    ['review-role unit', {}, 'peer-review-c'],
  ];
  it.each(refusals)('U2 refuses %s', async (_name, options, unit = 'implement-a') => {
    const parent = tempDir('bench-restore-parent-');
    const code = await codeOf(restoreBaseFromPack(buildPack(fx, options), unit, parent));
    expect(code).toBe('restore_unavailable');
    expect(readdirSync(parent)).toEqual([]);
  });

  /** A real Map whose reads and iteration are recorded. */
  class RecordingMap extends Map<string, Buffer> {
    reads: string[] = [];
    iterated = false;
    override get(key: string) {
      this.reads.push(key);
      return super.get(key);
    }
    override has(key: string) {
      this.reads.push(key);
      return super.has(key);
    }
    override entries() {
      this.iterated = true;
      return super.entries();
    }
    override keys() {
      this.iterated = true;
      return super.keys();
    }
    override values() {
      this.iterated = true;
      return super.values();
    }
    override forEach(...args: Parameters<Map<string, Buffer>['forEach']>) {
      this.iterated = true;
      super.forEach(...args);
    }
    override [Symbol.iterator]() {
      this.iterated = true;
      return super[Symbol.iterator]();
    }
  }
  const recorded = (): { pack: Pack; map: RecordingMap } => {
    const pack = buildPack(fx);
    const map = new RecordingMap(pack.objects);
    return { pack: { manifest: pack.manifest, objects: map }, map };
  };

  it('U3 reads only the state and the initial bundle, never a key object', async () => {
    const parent = tempDir('bench-restore-parent-');
    const { pack, map } = recorded();
    const keys = keySha(pack);
    expect(keys.every((k) => map.has(k))).toBe(true);
    map.reads.length = 0;
    const restored = await restoreBaseFromPack(pack, 'implement-a', parent);
    await restored.release();
    expect(new Set(map.reads)).toEqual(
      new Set([pack.manifest.inputs.state.sha256, pack.manifest.repository.bundleObject.sha256]),
    );
    expect(map.iterated).toBe(false);

    const review = recorded();
    review.map.reads.length = 0;
    expect(await codeOf(restoreBaseFromPack(review.pack, 'peer-review-c', parent))).toBe(
      'restore_unavailable',
    );
    for (const k of keySha(review.pack)) expect(review.map.reads).not.toContain(k);
    expect(review.map.iterated).toBe(false);
    expect(readdirSync(parent)).toEqual([]);
  });

  it('U4 the source names no key, grading, judge or credential surface', () => {
    const file = path.resolve(import.meta.dirname, '../src/benchmark/pack-restore.ts');
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2024, true);
    // names, not calls: catches `manifest.key`, `{ key }`, `manifest['key']` and each key member
    const FORBIDDEN_NAME = /^(key|facts|tests|ideals|rubric|correctionLog|readGradingKey)$/;
    const found: string[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && FORBIDDEN_NAME.test(node.text))
        found.push(`name ${node.text}`);
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
        if (/graders|judge|grade|verify|credential/.test(node.moduleSpecifier.text))
          found.push(`import ${node.moduleSpecifier.text}`);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(found).toEqual([]);
  });
});
