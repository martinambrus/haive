import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { gradeInputSchema, type Grade, type Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { BenchmarkStoreError } from '@haive/module-benchmarks/store';
import { visitCredentials } from '@haive/shared/credential-scan';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import {
  buildMutationManifest,
  mutationManifestJson,
  readTreeBlobs,
  snapshotTree,
} from '../src/benchmark/mutation.js';
import { RUN_MEMBER, blobMember, publishRunBundle } from '../src/benchmark/run-bundle.js';
import {
  ReplayRefusal,
  replayRun,
  type ReplayDeps,
  type ReplayGradeInput,
} from '../src/benchmark/replay.js';
import { fixture } from './support/benchmark-fixture.js';

const execCoreCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('../src/queues/cli-exec/exec-core.js', () => {
  execCoreCalls.n++;
  throw new Error('exec-core must never load');
});
vi.mock('../src/benchmark/credential-broker.js', () => {
  execCoreCalls.n++;
  throw new Error('credential-broker must never load');
});

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async (prefix = 'bench-replay-') => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
const put = async (root: string, rel: string, data: string | Buffer, mode?: number) => {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, data);
  if (mode !== undefined) await chmod(target, mode);
};

const BIN = randomBytes(200);
const BIN2 = randomBytes(150);
const makeBase = async (root: string) => {
  await put(root, 'README.md', 'hello\n');
  await put(root, 'src/a.ts', 'export const a = 1;\n');
  await put(root, 'bin/run.sh', '#!/bin/sh\n', 0o755);
  await put(root, 'blob.bin', BIN);
  await put(root, 'gone.txt', 'bye\n');
  await mkdir(path.join(root, 'emptydir'));
};
const mutate = async (root: string, extra = false) => {
  await put(root, 'blob.bin', BIN2); // binary change
  await chmod(path.join(root, 'src/a.ts'), 0o755); // mode change only
  await rm(path.join(root, 'gone.txt')); // delete
  await put(root, 'notes/todo.txt', 'untracked\n'); // untracked
  await put(root, 'assets/empty.dat', ''); // empty file
  await mkdir(path.join(root, 'newempty')); // empty directory
  if (extra) await put(root, 'README.md', 'hello changed\n');
};

const uuidOf = () => randomUUID();
const hex = () => randomBytes(32).toString('hex');

interface Opt {
  answer?: string;
  extraEdit?: boolean;
  post?: boolean | 'wrong';
  noApplyPort?: boolean;
  applyBuild?: string | null;
  parserBuild?: string;
  graderBuild?: string;
  graderVersion?: string;
  runKeyHash?: string;
  withMutation?: boolean;
  noAnswer?: boolean;
  finalized?: boolean;
  noArtifact?: boolean;
  verifier?: string;
  answerComplete?: boolean;
  verifierComplete?: boolean;
}

const pendingGrade = (i: ReplayGradeInput): Grade => ({
  schemaVersion: 1,
  graderVersion: i.graderVersion,
  status: 'not_run',
  score: null,
  checks: [],
  trapRecall: null,
  precision: { value: null, provisional: false },
  unmatchedClaims: [],
  coverage: { gradingStatus: 'needs_judge' },
  touchedTests: [],
});

// The base and result trees are built once per variant; a world only reads them.
interface Trees {
  baseDir: string;
  resultDir: string;
  result: Awaited<ReturnType<typeof snapshotTree>>;
  manifest: ReturnType<typeof buildMutationManifest>;
  blobs: Map<string, Buffer>;
  postHash: string;
}
const templates: string[] = [];
const treesByVariant = new Map<boolean, Trees>();
beforeAll(async () => {
  for (const extra of [false, true]) {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), 'bench-replay-base-'));
    const resultDir = await mkdtemp(path.join(os.tmpdir(), 'bench-replay-result-'));
    const postDir = await mkdtemp(path.join(os.tmpdir(), 'bench-replay-post-'));
    templates.push(baseDir, resultDir, postDir);
    await makeBase(baseDir);
    await makeBase(resultDir);
    await mutate(resultDir, extra);
    const base = await snapshotTree(baseDir);
    const result = await snapshotTree(resultDir);
    await cp(resultDir, postDir, { recursive: true, preserveTimestamps: true });
    await writeFile(path.join(postDir, 'applied.txt'), 'applied');
    treesByVariant.set(extra, {
      baseDir,
      resultDir,
      result,
      manifest: buildMutationManifest(base, result),
      blobs: await readTreeBlobs(resultDir, result.files),
      postHash: (await snapshotTree(postDir)).hash,
    });
  }
});
afterAll(async () => {
  for (const dir of templates.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function world(o: Opt = {}) {
  const root = await tmp('bench-replay-root-');
  const artifacts = await ArtifactStore.open(root);
  const {
    baseDir,
    result,
    manifest,
    blobs,
    postHash: appliedHash,
  } = treesByVariant.get(o.extraEdit === true)!;
  const postHash: string | null = o.post ? appliedHash : null;
  const applyScratch: string[] = [];
  const applyWrite = async (anchor: string, text: string) => {
    applyScratch.push(anchor);
    await writeFile(path.join(anchor, 'applied.txt'), text);
  };
  const answer = Buffer.from(o.answer ?? 'the answer\n');
  const needed = new Set<string>();
  for (const e of manifest.entries)
    if (e.kind === 'file' && e.op !== 'delete') needed.add(e.after.sha256);
  const members = [
    ...(o.noAnswer
      ? []
      : [
          {
            name: RUN_MEMBER.answer,
            bytes: answer,
            mediaType: 'text/plain',
            complete: o.answerComplete ?? true,
          },
        ]),
    ...(o.withMutation === false
      ? []
      : [
          {
            name: RUN_MEMBER.mutationManifest,
            bytes: Buffer.from(mutationManifestJson(manifest)),
            mediaType: 'application/json',
            complete: true,
          },
          ...[...needed].map((sha) => ({
            name: blobMember(sha),
            bytes: blobs.get(sha)!,
            mediaType: 'application/octet-stream',
            complete: true,
          })),
        ]),
    ...(o.verifier
      ? [
          {
            name: RUN_MEMBER.verifier,
            bytes: Buffer.from(o.verifier),
            mediaType: 'application/json',
            complete: o.verifierComplete ?? true,
          },
        ]
      : []),
  ];
  const runId = uuidOf();
  const bundleRef = await publishRunBundle(artifacts, { runId, members });

  const keyHash = o.runKeyHash ?? hex();
  const unitId = 'impl-a';
  const fx = fixture().manifest;
  const mkManifest = (kh: string) => ({
    ...fx,
    inputHash: 'c'.repeat(64),
    keyHash: kh,
    inputs: {
      ...fx.inputs,
      fixtures: [{ ...fx.inputs.fixtures[0]!, unitId, applyMode: 'isolated-once' as const }],
    },
  });
  const packs = new Map<string, { row: Record<string, unknown>; pack: Pack }>();
  const addPack = (kh: string) => {
    const manifestValue = mkManifest(kh);
    const ref = `artifact:pack:sha256:${hex()}`;
    packs.set(kh, {
      row: {
        packId: manifestValue.packId,
        inputHash: manifestValue.inputHash,
        keyHash: kh,
        manifest: manifestValue,
        artifactRef: ref,
      },
      pack: { manifest: manifestValue as never, objects: new Map() },
    });
    return kh;
  };
  addPack(keyHash);

  const runRow = {
    id: runId,
    packId: 'synthetic-v1',
    inputHash: 'c'.repeat(64),
    keyHash,
    snapshot: { unitId },
    outcome: o.finalized === false ? null : 'succeeded',
    result:
      o.finalized === false
        ? null
        : {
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
            artifactRef: o.noArtifact ? null : bundleRef,
            preApplyHash: result.hash,
            postApplyHash: postHash === null ? null : o.post === 'wrong' ? postHash : postHash,
          },
  };

  const rows: Record<string, unknown>[] = [];
  let tick = 0;
  const appendSpy = vi.fn();
  const store = {
    getRun: async (id: string) => (id === runId ? (runRow as never) : null),
    getPack: async (_p: string, _i: string, kh: string) => (packs.get(kh)?.row as never) ?? null,
    getGrade: async (r: string, g: string, k: string, i: string) =>
      (rows.find(
        (x) => x.runId === r && x.graderVersion === g && x.keyHash === k && x.replayIdentity === i,
      ) as never) ?? null,
    listGrades: async (r: string, q: { limit: number; cursor?: string }) => {
      const all = rows.filter((x) => x.runId === r);
      const from = q.cursor ? Number(q.cursor) : 0;
      const items = all.slice(from, from + q.limit);
      return {
        items: items as never[],
        nextCursor: from + q.limit < all.length ? String(from + q.limit) : null,
      };
    },
    appendGrade: async (value: unknown) => {
      appendSpy(value);
      const g = gradeInputSchema.parse(value);
      if (
        rows.some(
          (x) =>
            x.runId === g.runId &&
            x.graderVersion === g.graderVersion &&
            x.keyHash === g.keyHash &&
            x.replayIdentity === g.replayIdentity,
        )
      )
        throw new BenchmarkStoreError('grade_exists');
      rows.push({
        runId: g.runId,
        graderVersion: g.graderVersion,
        keyHash: g.keyHash,
        replayIdentity: g.replayIdentity,
        breakdown: g.grade,
        artifactRef: g.artifactRef,
        supersedes: g.supersedes,
        supersededGraderVersion: g.supersedes?.graderVersion ?? null,
        supersededKeyHash: g.supersedes?.keyHash ?? null,
        supersededReplayIdentity: g.supersedes?.replayIdentity ?? null,
        createdAt: String(++tick).padStart(8, '0'),
      });
    },
  };

  const scratchParent = await tmp('bench-replay-scratch-');
  const restored: string[] = [];
  let baseTamper: (() => Promise<void>) | null = null;
  const judge = vi.fn(() => {
    throw new Error('a judge must never be called');
  });
  const apply = vi.fn(async (i: { anchor: string }) => {
    await applyWrite(i.anchor, o.post === 'wrong' ? 'different' : 'applied');
    return { output: Buffer.from('apply output') };
  });
  const gradePort = vi.fn((i: ReplayGradeInput) => {
    if (i.pack.manifest.keyHash !== keyHash) return { grade: pendingGrade(i), identity: hex() };
    void judge;
    const grade: Grade = {
      ...pendingGrade(i),
      status: 'graded',
      score: 50,
      coverage: { output: i.output as never },
    };
    return { grade, identity: sha256(canonicalJson({ output: i.output })) };
  });
  const deps: ReplayDeps = {
    store,
    artifacts,
    loadPack: async (loc) => {
      for (const p of packs.values())
        if (artifacts.packLocation(p.row.artifactRef as string).rel === loc.rel) return p.pack;
      throw new Error('absent');
    },
    restoreBase: async (_pack, _unit, parent) => {
      const dir = await mkdtemp(path.join(parent, 'restore-'));
      restored.push(dir);
      await cp(baseDir, dir, { recursive: true, preserveTimestamps: true });
      await baseTamper?.();
      if (baseTamper === null) void 0;
      return {
        anchor: dir,
        release: async () => {
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
    parseAnswer: (_f, text) => ({ text }),
    grade: gradePort,
    apply: o.noApplyPort ? undefined : { build: o.applyBuild ?? 'apply-1', run: apply },
    scratchParent,
    builds: {
      apply: o.applyBuild === undefined ? 'apply-1' : o.applyBuild,
      parser: o.parserBuild ?? 'parser-1',
      grader: o.graderBuild ?? 'grader-1',
    },
  };
  return {
    deps,
    runId,
    keyHash,
    rows,
    appendSpy,
    judge,
    apply,
    restored,
    scratchParent,
    root,
    members,
    addPack,
    packs,
    gradePort,
    applyScratch,
    tamperBase: (fn: (dir: string) => Promise<void>) => {
      baseTamper = async () => fn(restored.at(-1)!);
    },
    run: (req: { graderVersion?: string; keyHash?: string } = {}) =>
      replayRun(deps, {
        runId,
        graderVersion: req.graderVersion ?? 's5a-v4',
        keyHash: req.keyHash,
      }),
  };
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return err instanceof ReplayRefusal ? err.code : `other:${String(err)}`;
  }
  return 'none';
};
const gradeFile = (root: string, sha: string) =>
  path.join(root, 'blobs/sha256', sha.slice(0, 2), sha);

describe('replay: identical twice', () => {
  it('replays binary, mode, delete, untracked, empty file and empty dir twice with equal outcomes', async () => {
    const w = await world({ post: true });
    const first = await w.run();
    const second = await w.run();
    expect(first.status).toBe('appended');
    expect(second.status).toBe('unchanged');
    expect({ ...first, status: 0 }).toEqual({ ...second, status: 0 });
    expect(first.trees?.post).not.toBeNull();
    expect(first.trees?.base).not.toBe(first.trees?.pre);
    expect(canonicalJson(first.grade)).toBe(canonicalJson(second.grade));
    expect(w.rows).toHaveLength(1);
    expect(w.appendSpy).toHaveBeenCalledTimes(1);
    expect(new Set(w.restored).size).toBe(2);
    for (const dir of w.restored) await expect(stat(dir)).rejects.toThrow();
  });
  it('negative: a different answer is a different identity, not unchanged', async () => {
    const a = await world();
    const b = await world({ answer: 'other\n' });
    expect((await a.run()).gradeIdentity).not.toBe((await b.run()).gradeIdentity);
  });
  it('a new grader build with the same grade is a second record, not unchanged', async () => {
    const w = await world({ post: true });
    const first = await w.run();
    w.deps.builds.grader = 'grader-2';
    const second = await w.run();
    expect(first.status).toBe('appended');
    expect(second.status).toBe('appended');
    expect(w.rows).toHaveLength(2);
  });
});

describe('replay: pre versus post apply', () => {
  it('applies exactly once per replay, each on a freshly restored copy', async () => {
    const w = await world({ post: true });
    await w.run();
    await w.run();
    expect(w.apply).toHaveBeenCalledTimes(2);
    expect(new Set(w.applyScratch).size).toBe(2);
    expect(w.applyScratch).toEqual(w.restored);
  });
  it('an apply that produces another tree is tree_mismatch', async () => {
    const w = await world({ post: 'wrong' });
    // the recorded post hash is for 'applied'; the port writes 'different'
    expect(await codeOf(w.run())).toBe('tree_mismatch');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('no apply port with a recorded post hash is apply_unavailable, before any restore', async () => {
    const w = await world({ post: true, noApplyPort: true });
    expect(await codeOf(w.run())).toBe('apply_unavailable');
    expect(w.restored).toHaveLength(0);
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('an apply port whose build differs from the recorded build is refused before it runs', async () => {
    const w = await world({ post: true });
    w.deps.apply!.build = 'apply-other';
    expect(await codeOf(w.run())).toBe('apply_build_mismatch');
    expect(w.restored).toHaveLength(0);
    expect(w.apply).not.toHaveBeenCalled();
    expect(w.appendSpy).not.toHaveBeenCalled();
    expect(w.rows).toHaveLength(0);
  });
  it('negative: no recorded post hash runs no apply', async () => {
    const w = await world();
    await w.run();
    expect(w.apply).not.toHaveBeenCalled();
  });
});

describe('replay: zero calls', () => {
  it('imports no executor, broker, adapter, dispatcher, queue, sandbox or db module', async () => {
    const file = path.join(__dirname, '../src/benchmark/replay.ts');
    const sf = ts.createSourceFile(
      file,
      await readFile(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const specs: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
        specs.push(node.moduleSpecifier.text);
      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        specs.push(node.moduleSpecifier.text);
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0])
      )
        specs.push(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(specs.length).toBeGreaterThan(3);
    const forbidden =
      /exec-core|invocation-kernel|cli-adapters|credential-broker|\/sandbox\/|dispatcher|\/queues\/|step-engine|orchestrator|capture-inventory|(^|\/)(capture|payloads|prepare-unit|preparation-payload)\.js$|^postgres$|^ioredis$|^bullmq$|^drizzle|@haive\/database|node:child_process|\/db\//;
    expect(specs.filter((s) => forbidden.test(s))).toEqual([]);
  });
  it('negative: the scan would catch a forbidden specifier', () => {
    expect(/exec-core|credential-broker/.test('../queues/cli-exec/exec-core.js')).toBe(true);
  });
  it('a whole replay never loads the mocked exec-core or credential-broker', async () => {
    const w = await world({ post: true });
    await w.run();
    expect(execCoreCalls.n).toBe(0);
    expect(w.judge).not.toHaveBeenCalled();
  });
});

describe('replay: refusals never recapture', () => {
  it('a missing bundle is artifact_missing', async () => {
    const w = await world();
    const run = await w.deps.store.getRun(w.runId);
    const ref = run!.result!.artifactRef!;
    await chmod(gradeFile(w.root, ref.slice(-64)), 0o600);
    await rm(gradeFile(w.root, ref.slice(-64)));
    expect(await codeOf(w.run())).toBe('artifact_missing');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('a run with no artifact reference is artifact_missing', async () => {
    const w = await world({ noArtifact: true });
    expect(await codeOf(w.run())).toBe('artifact_missing');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('a truncated answer or verifier is artifact_incomplete and grades nothing', async () => {
    const answer = await world({ answerComplete: false });
    expect(await codeOf(answer.run())).toBe('artifact_incomplete');
    expect(answer.restored).toHaveLength(0);
    expect(answer.gradePort).not.toHaveBeenCalled();
    expect(answer.appendSpy).not.toHaveBeenCalled();
    const verifier = await world({ verifier: '{"passed":true}', verifierComplete: false });
    expect(await codeOf(verifier.run())).toBe('artifact_incomplete');
    expect(verifier.gradePort).not.toHaveBeenCalled();
    expect(verifier.appendSpy).not.toHaveBeenCalled();
  });
  it('negative: complete members of the same shape replay', async () => {
    const w = await world({ verifier: '{"passed":true}' });
    expect((await w.run()).status).toBe('appended');
  });
  it('a missing answer is artifact_missing', async () => {
    const w = await world({ noAnswer: true });
    expect(await codeOf(w.run())).toBe('artifact_missing');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('a flipped blob byte is artifact_corrupt', async () => {
    const w = await world();
    const blob = w.members.find((m) => m.name.startsWith('blob.') && m.bytes.length > 0)!;
    const file = gradeFile(w.root, sha256(blob.bytes));
    await chmod(file, 0o600);
    const bytes = await readFile(file);
    bytes[0] = bytes[0]! ^ 1;
    await writeFile(file, bytes);
    expect(await codeOf(w.run())).toBe('artifact_corrupt');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('a base tree differing by one byte is tree_mismatch', async () => {
    const w = await world();
    w.tamperBase(async (dir) => writeFile(path.join(dir, 'README.md'), 'hellp\n'));
    expect(await codeOf(w.run())).toBe('tree_mismatch');
    expect(w.appendSpy).not.toHaveBeenCalled();
    for (const dir of w.restored) await expect(stat(dir)).rejects.toThrow();
  });
  it('an absent pack directory is artifact_missing and a damaged one is artifact_corrupt', async () => {
    const w = await world();
    const deps = { ...w.deps, loadPack: undefined };
    const run = () => replayRun(deps, { runId: w.runId, graderVersion: 's5a-v4' });
    expect(await codeOf(run())).toBe('artifact_missing');
    const row = await w.deps.store.getPack('synthetic-v1', 'c'.repeat(64), w.keyHash);
    const dir = path.join(w.root, w.deps.artifacts.packLocation(row!.artifactRef).rel);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'manifest.json'), 'not json');
    expect(await codeOf(run())).toBe('artifact_corrupt');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('a bundle recorded for another run is artifact_corrupt', async () => {
    const w = await world();
    const deps = {
      ...w.deps,
      artifacts: Object.assign(Object.create(w.deps.artifacts) as typeof w.deps.artifacts, {
        getBundle: async (ref: string) => {
          const bundle = await w.deps.artifacts.getBundle(ref);
          return {
            ...bundle,
            manifest: { ...bundle.manifest, subject: { kind: 'run' as const, id: randomUUID() } },
          };
        },
      }),
    };
    expect(await codeOf(replayRun(deps, { runId: w.runId, graderVersion: 's5a-v4' }))).toBe(
      'artifact_corrupt',
    );
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('a scratch release failure never replaces the error, and surfaces when nothing else failed', async () => {
    const w = await world();
    const failing = {
      ...w.deps,
      restoreBase: async (...args: Parameters<typeof w.deps.restoreBase>) => {
        const scratch = await w.deps.restoreBase(...args);
        return {
          anchor: scratch.anchor,
          release: async () => {
            await scratch.release();
            throw new Error('release failed');
          },
        };
      },
    };
    w.tamperBase(async (dir) => writeFile(path.join(dir, 'README.md'), 'hellp\n'));
    expect(await codeOf(replayRun(failing, { runId: w.runId, graderVersion: 's5a-v4' }))).toBe(
      'tree_mismatch',
    );
    const ok = await world();
    const okFailing = {
      ...ok.deps,
      restoreBase: async (...args: Parameters<typeof ok.deps.restoreBase>) => {
        const scratch = await ok.deps.restoreBase(...args);
        return {
          anchor: scratch.anchor,
          release: async () => {
            await scratch.release();
            throw new Error('release failed');
          },
        };
      },
    };
    expect(await codeOf(replayRun(okFailing, { runId: ok.runId, graderVersion: 's5a-v4' }))).toBe(
      'other:Error: release failed',
    );
  });
  it('a pack whose manifest differs is pack_mismatch', async () => {
    const w = await world();
    const entry = w.packs.get(w.keyHash)!;
    entry.pack = { ...entry.pack, manifest: { ...entry.pack.manifest, topicTags: ['other'] } };
    expect(await codeOf(w.run())).toBe('pack_mismatch');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('a run that is not finalized is run_not_finalized', async () => {
    const w = await world({ finalized: false });
    expect(await codeOf(w.run())).toBe('run_not_finalized');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('an unknown run is run_missing and an unknown key hash is key_missing', async () => {
    const w = await world();
    expect(await codeOf(replayRun(w.deps, { runId: uuidOf(), graderVersion: 's5a-v4' }))).toBe(
      'run_missing',
    );
    expect(await codeOf(w.run({ keyHash: hex() }))).toBe('key_missing');
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
  it('negative: the unbroken world replays', async () => {
    const w = await world();
    expect((await w.run()).status).toBe('appended');
  });
});

describe('replay: semantic key correction', () => {
  it('a corrected key returns the pending grade superseding the earlier one, with no judge', async () => {
    const w = await world();
    const first = await w.run();
    const corrected = w.addPack(hex());
    const second = await w.run({ keyHash: corrected });
    expect(second.status).toBe('appended');
    expect(second.grade.status).toBe('not_run');
    expect(second.grade.score).toBeNull();
    expect((second.grade.coverage as { gradingStatus: string }).gradingStatus).toBe('needs_judge');
    const stored = w.appendSpy.mock.calls.at(-1)![0] as {
      supersedes: { replayIdentity: string; keyHash: string } | null;
    };
    expect(stored.supersedes).toMatchObject({
      keyHash: w.keyHash,
      replayIdentity: first.gradeIdentity,
    });
    expect(w.judge).not.toHaveBeenCalled();
  });
  it('a second correction supersedes the head of the chain, not the original again', async () => {
    const w = await world();
    await w.run();
    const k1 = w.addPack(hex());
    const second = await w.run({ keyHash: k1 });
    const k2 = w.addPack(hex());
    await w.run({ keyHash: k2 });
    const stored = w.appendSpy.mock.calls.at(-1)![0] as {
      supersedes: { replayIdentity: string; keyHash: string } | null;
    };
    expect(stored.supersedes).toMatchObject({ keyHash: k1, replayIdentity: second.gradeIdentity });
    const k3 = w.addPack(hex());
    const fourth = await w.run({ keyHash: k3 });
    expect(fourth.status).toBe('appended');
    const last = w.appendSpy.mock.calls.at(-1)![0] as { supersedes: { keyHash: string } | null };
    expect(last.supersedes?.keyHash).toBe(k2);
  });
  it('negative: a replay under the run own key supersedes nothing', async () => {
    const w = await world();
    await w.run();
    const stored = w.appendSpy.mock.calls[0]![0] as { supersedes: unknown };
    expect(stored.supersedes).toBeNull();
  });
});

describe('replay: secret fallback', () => {
  it('refuses a secret-looking grade, stores nothing and does not echo the content', async () => {
    const w = await world();
    const secret = ['ghp', '_', randomBytes(18).toString('hex')].join('');
    let hit = false;
    visitCredentials(secret, () => {
      hit = true;
    });
    expect(hit).toBe(true);
    w.deps.grade = (i) => ({
      grade: { ...pendingGrade(i), status: 'graded', score: 1, unmatchedClaims: [secret] },
      identity: hex(),
    });
    let text = '';
    let code = '';
    try {
      await w.run();
    } catch (err) {
      code = (err as ReplayRefusal).code;
      text = String((err as Error).message) + JSON.stringify(err);
    }
    expect(code).toBe('secret_refused');
    expect(text.includes(secret)).toBe(false);
    expect(w.rows).toHaveLength(0);
    expect(w.appendSpy).not.toHaveBeenCalled();
  });
});

describe('replay: identity inputs', () => {
  const idOf = async (o: Opt, req: { graderVersion?: string; keyHash?: string } = {}) =>
    (await (await world(o)).run(req)).gradeIdentity;
  it('changes with every identity input and not with scratch, clock or run uuid', async () => {
    const key = hex();
    const baseline = await idOf({ runKeyHash: key });
    expect(await idOf({ runKeyHash: key })).toBe(baseline);
    const variants: [string, Opt, { graderVersion?: string }?][] = [
      ['answer', { runKeyHash: key, answer: 'x\n' }],
      ['mutation manifest', { runKeyHash: key, extraEdit: true }],
      ['post hash', { runKeyHash: key, post: true }],
      ['apply build', { runKeyHash: key, applyBuild: 'apply-2' }],
      ['parser build', { runKeyHash: key, parserBuild: 'parser-2' }],
      ['grader version', { runKeyHash: key }, { graderVersion: 's5a-v5' }],
      ['key hash', { runKeyHash: hex() }],
      ['verifier', { runKeyHash: key, verifier: '{"passed":true}' }],
    ];
    const seen = new Set([baseline]);
    for (const [name, opt, req] of variants) {
      let id: string;
      try {
        id = await idOf(opt, req);
      } catch (err) {
        // a grader version the fake grade cannot honour still proves the point below
        throw new Error(`${name}: ${String(err)}`, { cause: err });
      }
      expect(seen.has(id), name).toBe(false);
      seen.add(id);
    }
  });
});

describe('replay: grader version', () => {
  it('a graded result of another grader version is refused before anything is written', async () => {
    const w = await world();
    const original = w.gradePort.getMockImplementation()!;
    w.gradePort.mockImplementation((i) => {
      const r = original(i);
      return { ...r, grade: { ...r.grade, graderVersion: 'other-grader-v9' } };
    });
    expect(await codeOf(w.run())).toBe('grader_version_mismatch');
    expect(w.appendSpy).not.toHaveBeenCalled();
    expect(w.rows).toHaveLength(0);
  });
});
