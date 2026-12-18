import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Grade } from '@haive/module-benchmarks/contracts';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { mutationManifestJson } from '../src/benchmark/mutation.js';
import { restoreBaseFromPack } from '../src/benchmark/pack-restore.js';
import { ReplayRefusal } from '../src/benchmark/replay.js';
import { RUN_MEMBER, blobMember, publishRunBundle } from '../src/benchmark/run-bundle.js';
import { FakeStore, removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import {
  buildOracle,
  buildPack,
  buildRestoreFixture,
  type Oracle,
  type PackOptions,
  type RestoreFixture,
} from './support/benchmark-pack-restore-fixture.js';

// The synthetic grader never reaches a key: the grade port is injected below.
let fx: RestoreFixture;
let oracle: Oracle;
let oracleNoOverlay: Oracle;
beforeAll(async () => {
  fx = await buildRestoreFixture();
  oracle = await buildOracle();
  oracleNoOverlay = await buildOracle({ withOverlay: false });
});
afterAll(async () => {
  await fx.dispose();
  await oracle.dispose();
  await oracleNoOverlay.dispose();
});
afterEach(removeTempDirs);

const grade: Grade = {
  schemaVersion: 1,
  graderVersion: 'g1',
  status: 'not_run',
  score: null,
  checks: [],
  trapRecall: null,
  precision: { value: null, provisional: true },
  unmatchedClaims: [],
  coverage: null,
  touchedTests: [],
};

async function world(
  o: {
    oracle?: Oracle;
    withMutation?: boolean;
    postApplyHash?: string | null;
    pack?: PackOptions;
    viaRoot?: boolean;
  } = {},
) {
  const source = o.oracle ?? oracle;
  const withMutation = o.withMutation ?? true;
  const root = tempDir('haive-bench-root-');
  const scratchParent = tempDir('haive-bench-scratch-');
  const artifacts = await ArtifactStore.open(root);
  const pack = buildPack(fx, o.pack);
  const runId = randomUUID();
  const needed = new Set<string>();
  for (const e of source.manifest.entries)
    if (e.kind === 'file' && e.op !== 'delete') needed.add(e.after.sha256);
  const bundleRef = await publishRunBundle(artifacts, {
    runId,
    members: [
      {
        name: RUN_MEMBER.answer,
        bytes: Buffer.from('the answer\n'),
        mediaType: 'text/plain',
        complete: true,
      },
      ...(withMutation
        ? [
            {
              name: RUN_MEMBER.mutationManifest,
              bytes: Buffer.from(mutationManifestJson(source.manifest)),
              mediaType: 'application/json',
              complete: true,
            },
            ...[...needed].map((sha) => ({
              name: blobMember(sha),
              bytes: source.blobs.get(sha)!,
              mediaType: 'application/octet-stream',
              complete: true,
            })),
          ]
        : []),
    ],
  });
  const store = new FakeStore();
  await store.insertPack(pack, `artifact:pack:sha256:${randomBytes(32).toString('hex')}`);
  store.runs.set(runId, {
    id: runId,
    packId: pack.manifest.packId,
    inputHash: pack.manifest.inputHash,
    keyHash: pack.manifest.keyHash,
    snapshot: { unitId: 'implement-a' },
    outcome: 'succeeded',
    result: {
      outcome: 'succeeded',
      exclusions: [],
      startedAt: null,
      endedAt: new Date().toISOString(),
      durationMs: null,
      effortDecision: null,
      servedModel: null,
      usage: null,
      cost: null,
      tools: null,
      touchedTests: [],
      artifactRef: bundleRef,
      preApplyHash: withMutation ? source.resultHash : null,
      postApplyHash: withMutation ? (o.postApplyHash ?? null) : null,
    },
  } as never);
  const deps = (restoreBase?: NonNullable<BenchDeps['replay']>['restoreBase']): BenchDeps => ({
    openStore: async () => store.handle(),
    ...(o.viaRoot ? { scratchRoot: scratchParent } : {}),
    replay: {
      loadPack: async () => pack,
      parseAnswer: () => ({ parsed: true }),
      grade: () => ({ grade, identity: sha256('identity') }),
      ...(o.viaRoot ? {} : { scratchParent }),
      ...(restoreBase ? { restoreBase } : {}),
    },
  });
  const run = async (d: BenchDeps) => {
    const out: string[] = [];
    const code = await runBenchCommand(
      ['replay', '--run', runId, '--grader-version', 'g1', '--artifact-root', root],
      { ...d, stdout: (l) => out.push(l), stderr: () => undefined },
    );
    return { code, lines: out.map((l) => JSON.parse(l) as Record<string, unknown>), out };
  };
  return { store, scratchParent, deps, run };
}

describe('bench replay restores the base from the pack alone', () => {
  it('B1 replays a run that has a mutation manifest', async () => {
    const w = await world();
    const r = await w.run(w.deps());
    expect(r.code).toBe(0);
    expect(r.lines[0]).toMatchObject({ result: 'replayed' });
    expect(w.store.grades.size).toBe(1);
    expect(readdirSync(w.scratchParent)).toEqual([]);
  });

  it('B2 still refuses a recorded post-apply tree without an apply port', async () => {
    const w = await world({ postApplyHash: sha256('post') });
    const r = await w.run(w.deps());
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'apply_unavailable' }]);
    expect(w.store.grades.size).toBe(0);
    expect(readdirSync(w.scratchParent)).toEqual([]);
  });

  it('B3 refuses a recorded base tree the pack cannot reproduce', async () => {
    const w = await world({ oracle: oracleNoOverlay });
    const r = await w.run(w.deps());
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'tree_mismatch' }]);
    expect(w.store.grades.size).toBe(0);
    expect(readdirSync(w.scratchParent)).toEqual([]);
  });

  it('B4 leaves a run without a mutation manifest untouched by the restore', async () => {
    const w = await world({ withMutation: false });
    const spy = vi.fn(async () => {
      throw new ReplayRefusal('apply_unavailable');
    });
    const dflt = await w.run(w.deps());
    const old = await w.run(w.deps(spy));
    expect(dflt.code).toBe(0);
    expect(dflt.lines[0]).toMatchObject({ result: 'replayed' });
    expect(old.out).toEqual(dflt.out);
    expect(w.store.grades.size).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('B5 refuses a pack whose bundle bytes no longer match the manifest', async () => {
    const w = await world({ pack: { flipBundle: true } });
    const r = await w.run(w.deps());
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'restore_unavailable' }]);
    expect(w.store.grades.size).toBe(0);
    expect(readdirSync(w.scratchParent)).toEqual([]);
  });

  describe('the restore parent is private to the invocation', () => {
    const spied = () => {
      const seen: { parent: string; mode: number; entries: string[] }[] = [];
      const restore: NonNullable<BenchDeps['replay']>['restoreBase'] = async (p, u, parent) => {
        seen.push({
          parent,
          mode: statSync(parent).mode & 0o777,
          entries: readdirSync(parent),
        });
        return restoreBaseFromPack(p, u, parent);
      };
      return { seen, restore };
    };

    it('P1 hands the restore a fresh 0700 directory under the scratch root, removed afterwards', async () => {
      for (const o of [{}, { oracle: oracleNoOverlay }]) {
        const w = await world({ ...o, viaRoot: true });
        const { seen, restore } = spied();
        const r = await w.run(w.deps(restore));
        expect(r.code).toBe('oracle' in o ? 3 : 0);
        expect(seen).toHaveLength(1);
        expect(seen[0]!.parent).not.toBe(w.scratchParent);
        expect(path.dirname(seen[0]!.parent)).toBe(w.scratchParent);
        expect(seen[0]!.mode).toBe(0o700);
        expect(readdirSync(w.scratchParent)).toEqual([]);
      }
    });

    it('P2 never uses or writes into a replay directory planted in the scratch root', async () => {
      const w = await world({ viaRoot: true });
      const planted = path.join(w.scratchParent, 'replay-planted');
      mkdirSync(planted);
      const { seen, restore } = spied();
      const r = await w.run(w.deps(restore));
      expect(r.code).toBe(0);
      expect(seen[0]!.parent).not.toBe(planted);
      expect(readdirSync(planted)).toEqual([]);
      expect(readdirSync(w.scratchParent)).toEqual(['replay-planted']);
    });
  });
});
