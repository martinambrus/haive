import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const services = vi.hoisted(() => ({
  database: vi.fn(() => {
    throw new Error('Forbidden database');
  }),
  redis: vi.fn(() => {
    throw new Error('Forbidden Redis');
  }),
  executor: vi.fn(() => {
    throw new Error('Forbidden model executor');
  }),
  boot: vi.fn(() => {
    throw new Error('Forbidden worker boot import');
  }),
}));
vi.mock('postgres', () => ({ default: services.database }));
vi.mock('ioredis', () => ({ default: services.redis, Redis: services.redis }));
vi.mock('../src/index.js', () => services.boot());
vi.mock('../src/bootstrap.js', () => services.boot());
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  executeByKind: services.executor,
  executeCliSpec: services.executor,
}));

import type { Pack } from '@haive/module-benchmarks/contracts';
import { readPackDirectory, sealManifest, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { CaptureUnitId } from '../src/benchmark/authored-inputs.js';
import { capturePreparedDispatch, promptBytes } from '../src/benchmark/capture.js';
import type { CaptureDeps } from '../src/benchmark/capture-controller.js';
import { main, type CliDeps } from '../src/benchmark/cli.js';
import { deriveTriage } from '../src/benchmark/derive/triage.js';
import type { UnitDerivation } from '../src/benchmark/derive/types.js';
import { comparePacks, publishPack } from '../src/benchmark/publish-pack.js';
import { captureBenchmarkUnit, dispatchProfile } from '../src/benchmark/prepare-unit.js';
import { withWorktreeGitBoundary } from '../src/repo/worktree-git-boundary.js';
import {
  buildCaptureFixture,
  BUILD,
  evidence,
  inspectImage,
  uuid,
} from './support/benchmark-capture-fixture.js';

const fakeDetect: Record<string, Record<string, unknown>> = {
  implement: {
    specSummary: '',
    spec: '',
    specView: '',
    sandboxWorkspacePath: '/haive/workdir',
    gateFeedback: '',
    fixContext: null,
    fixIsHuman: false,
    fixMarked: false,
    fixGuidance: '',
    sameCheckRepeat: null,
    priorFixContext: '',
    round: 0,
    planImpact: '',
    browserTesting: false,
  },
  plan: {
    mode: 'from_repo',
    repositoryId: null,
    existingNodeCount: 0,
    hasRoot: false,
    kbFiles: [],
    brief: '',
    repoName: '',
  },
  peer: {
    spec: '',
    implementationFiles: { files: [], total: 0, truncated: false },
    debtBlock: '',
    level: 'none',
    promptDefectCapture: false,
    reviewDimensionIds: [],
  },
};
const fakeIdentity = {
  implement: { shape: 'llm', agentId: null, seat: null },
  plan: { shape: 'mining', agentId: `plan-expand-${uuid}-p1`, seat: 'expand' },
  peer: { shape: 'mining', agentId: 'peer-reviewer', seat: 'peer-reviewer' },
} as const;
const fakeDerivation =
  (kind: keyof typeof fakeDetect): UnitDerivation =>
  async () => ({
    identity: fakeIdentity[kind as keyof typeof fakeIdentity],
    detect: structuredClone(fakeDetect[kind]!),
    form: {},
    upstream: {},
    plan:
      kind === 'plan'
        ? { nodes: [{ id: uuid, version: 1 }], targetId: uuid, expectedVersion: 1 }
        : { nodes: [], targetId: null, expectedVersion: null },
    hostPathBindings: [],
    preparationReads: [],
  });
const derivations = (): Record<CaptureUnitId, UnitDerivation> => ({
  'triage-a': deriveTriage,
  'triage-b': deriveTriage,
  'triage-c': deriveTriage,
  'implement-a': fakeDerivation('implement'),
  'implement-b': fakeDerivation('implement'),
  'plan-expand-c': fakeDerivation('plan'),
  'peer-review-c': fakeDerivation('peer'),
});

/** Real triage capture/replay; the four units without derivations get consistent fixtures. */
const hybridCapture: NonNullable<CaptureDeps['captureUnit']> = async (args, ctx) => {
  const { unitId } = args.identity;
  if (unitId.startsWith('triage')) return captureBenchmarkUnit(args, ctx);
  const ref = await capturePreparedDispatch(
    {
      ...args.identity,
      packId: args.packId,
      provenance: args.provenance,
      readSet: args.readSet,
      sourcePrompt: `source ${unitId}`,
      adaptedPrompt: withWorktreeGitBoundary(
        `final ${unitId}`,
        args.readSet.runtime.worktreeGitBoundary,
      ),
      sourceHashes: args.sourceHashes,
      retrievalSnapshot: args.retrievalSnapshot,
      treeBefore: args.treeBefore,
      environment: args.environment,
      baselineDispatch: dispatchProfile(ctx),
      hostPathBindings: args.hostPathBindings ?? [],
      deliveryHash: sha256(`delivery ${unitId}`),
    },
    ctx,
  );
  return { ref, prepared: undefined as never };
};
const hybridReplay: NonNullable<CaptureDeps['replayUnit']> = async (ref, ctx) => {
  if (ref.fixture.unitId.startsWith('triage'))
    return (await import('../src/benchmark/prepare-unit.js')).prepareBenchmarkUnit(ref, ctx);
  return { dispatchPlan: { effectivePrompt: promptBytes(ref, ref.fixture.finalPrompt) } } as never;
};

const CANARY = 'CANARY-DOCUMENT-TEXT-7f3a';
const OTHER_BUILD = `commit:${'b'.repeat(40)}`;
let scratch: string;
let fixture: Awaited<ReturnType<typeof buildCaptureFixture>>;

async function writeInputs(dir: string, canary: boolean) {
  await mkdir(path.join(dir, 'kb'), { recursive: true });
  await writeFile(path.join(dir, 'authoring.json'), JSON.stringify(fixture.authoring));
  for (const [rel, bytes] of fixture.documents)
    await writeFile(
      path.join(dir, rel),
      canary && rel === 'kb/background.md'
        ? Buffer.concat([bytes, Buffer.from(` ${CANARY}`)])
        : bytes,
    );
  await writeFile(path.join(dir, 'evidence.json'), JSON.stringify(evidence));
}

async function work(
  canary = false,
  provenance: Pack['manifest']['provenance'] = 'public-authored',
) {
  const dir = await mkdtemp(path.join(scratch, 'work-'));
  await writeInputs(dir, canary);
  await mkdir(path.join(dir, 'packs'));
  const { inputHash: _i, keyHash: _k, ...body } = fixture.fixturePack.manifest;
  await publishPack(
    { ...fixture.fixturePack, manifest: sealManifest({ ...body, provenance }) },
    { parent: path.join(dir, 'packs'), name: 'captured' },
  );
  const scratchRoot = path.join(dir, 'tmp');
  await mkdir(scratchRoot);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const argv = (extra: string[], pack = 'packs/captured', build = BUILD) => [
    'capture',
    '--pack',
    pack,
    '--upstream',
    'authoring.json',
    '--producer-build',
    build,
    '--runtime-evidence',
    'evidence.json',
    ...extra,
  ];
  const run = (
    extra: string[],
    o: {
      pack?: string;
      build?: string;
      stamp?: string;
      deps?: Partial<CliDeps>;
      capture?: Partial<CaptureDeps>;
    } = {},
  ) =>
    main(argv(extra, o.pack, o.build), {
      derivations: derivations(),
      capture: {
        inspectImage,
        attestDeps: { computeStamp: async () => o.stamp ?? BUILD },
        captureUnit: hybridCapture,
        replayUnit: hybridReplay,
        ...o.capture,
      },
      cwd: '/nonexistent',
      env: { INIT_CWD: dir },
      scratchRoot,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      ...o.deps,
    });
  return { dir, scratchRoot, stdout, stderr, argv, run, last: () => JSON.parse(stdout.at(-1)!) };
}
const privateDir = async (parent: string, mode: number) => {
  const dir = await mkdtemp(path.join(parent, 'private-'));
  await chmod(dir, mode);
  return dir;
};
const readPack = (dir: string, name: string): Promise<Pack> => readPackDirectory(dir, name);
const PACK_FILES = ['manifest.json', 'objects'];

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'bench-cli-'));
  fixture = await buildCaptureFixture(scratch);
}, 60_000);
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe('bench capture command', () => {
  it('refuses malformed invocations with exit 2 and creates nothing (usage matrix)', async () => {
    const w = await work();
    const cases: string[][] = [
      [],
      ['publish'],
      w.argv(['--out', 'out', '--out', 'other']),
      w.argv(['--out', 'out', '--check']),
      w.argv([]),
      w.argv(['--out', 'out', '--unknown', 'x']),
      w.argv(['--out', 'out', '--private', '--private']),
      w.argv(['--out']),
      w.argv(['--out', '--private']),
      w.argv(['--check', '--check']),
      w.argv(['--out=out']),
      ['capture', '--out', 'out'],
    ];
    for (const argv of cases) {
      const before = await readdir(w.dir);
      const code = await main(argv, {
        derivations: derivations(),
        env: { INIT_CWD: w.dir },
        scratchRoot: w.scratchRoot,
        stdout: (l) => w.stdout.push(l),
        stderr: (l) => w.stderr.push(l),
      });
      expect(code, argv.join(' ')).toBe(2);
      expect(await readdir(w.dir)).toEqual(before);
      expect(await readdir(w.scratchRoot)).toEqual([]);
    }
    expect(w.stdout).toEqual([]);
    expect(w.stderr).toHaveLength(cases.length);
    expect(w.stderr.every((l) => l.startsWith('usage:'))).toBe(true);
  });

  it('publishes, then reports unchanged with an identical pack from a fresh scratch', async () => {
    const w = await work();
    expect(await w.run(['--out', 'out'])).toBe(0);
    const first = w.last();
    expect(first.result).toBe('published');
    expect(first.units).toHaveLength(7);
    expect(first.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    const published = await readPack(w.dir, 'out');
    expect(first.packId).toBe(published.manifest.packId);
    expect(await readdir(w.scratchRoot)).toEqual([]);
    expect(await w.run(['--out', 'out'])).toBe(0);
    expect(w.last()).toEqual({ ...first, result: 'unchanged' });
    expect(comparePacks(published, await readPack(w.dir, 'out')).same).toBe(true);
    expect((await readdir(w.dir)).filter((n) => n.startsWith('.'))).toEqual([]);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  }, 300_000);

  it('leaves no half pack, staging, lock or scratch when publication is interrupted', async () => {
    const w = await work();
    const before = await readdir(w.dir);
    const code = await w.run(['--out', 'out'], {
      deps: {
        beforeRename: async () => {
          throw new Error('interrupted');
        },
      },
    });
    expect(code).toBe(1);
    expect(w.stderr.at(-1)).toBe('interrupted');
    expect(await readdir(w.dir)).toEqual(before);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  }, 300_000);

  it('--check is fresh on a captured pack, stale after one authored byte, and writes nothing', async () => {
    const w = await work();
    expect(await w.run(['--out', 'out'])).toBe(0);
    const root = await readdir(w.dir);
    const manifest = await readFile(path.join(w.dir, 'out', 'manifest.json'));
    expect(await w.run(['--check'], { pack: 'out' })).toBe(0);
    expect(w.last()).toEqual({ result: 'fresh' });
    expect(await readdir(path.join(w.dir, 'out'))).toEqual(PACK_FILES);
    expect(await readdir(w.dir)).toEqual(root);
    expect(await readdir(w.scratchRoot)).toEqual([]);

    await appendFile(path.join(w.dir, 'kb/index-background.md'), ' ');
    expect(await w.run(['--check'], { pack: 'out' })).toBe(1);
    expect(w.last()).toEqual({ result: 'stale', reason: expect.any(String) });
    expect(await readFile(path.join(w.dir, 'out', 'manifest.json'))).toEqual(manifest);
    expect(await readdir(path.join(w.dir, 'out'))).toEqual(PACK_FILES);
    expect(await readdir(w.dir)).toEqual(root);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  }, 600_000);

  it('is stale under another producer build and refuses a build the running tool does not match', async () => {
    const w = await work();
    expect(await w.run(['--out', 'out'])).toBe(0);
    expect(await w.run(['--check'], { pack: 'out', build: OTHER_BUILD, stamp: OTHER_BUILD })).toBe(
      1,
    );
    expect(w.last()).toMatchObject({ result: 'stale' });

    const derive = vi.fn(derivations()['triage-a']);
    const capture = vi.fn(hybridCapture);
    w.stdout.length = 0;
    for (const extra of [['--check'], ['--out', 'again']]) {
      const code = await w.run(extra, {
        pack: extra[0] === '--check' ? 'out' : undefined,
        build: OTHER_BUILD,
        deps: { derivations: { ...derivations(), 'triage-a': derive } },
        capture: { captureUnit: capture as never },
      });
      expect(code).toBe(1);
      expect(w.stderr.at(-1)).toContain('Producer build differs');
    }
    expect(w.stdout).toEqual([]);
    expect(derive).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(await readdir(w.scratchRoot)).toEqual([]);
    expect(await readdir(w.dir)).not.toContain('again');
  }, 600_000);

  it('--private refuses a group-readable parent before creating scratch, and works in a private one', async () => {
    const w = await work(false, 'private-authored');
    const open = await privateDir(w.dir, 0o750);
    expect(await w.run(['--out', path.join(open, 'out'), '--private'])).toBe(1);
    expect(w.stderr.at(-1)).toBe('Private parent must be an owner-only directory');
    expect(await readdir(open)).toEqual([]);

    const closed = await privateDir(w.dir, 0o700);
    expect(await w.run(['--out', path.join(closed, 'out'), '--private']), w.stderr.join()).toBe(0);
    expect(w.last().result).toBe('published');
    expect(await readdir(closed)).toEqual(['out']);
    expect((await stat(path.join(closed, 'out'))).mode & 0o077).toBe(0);
    expect((await stat(path.join(closed, 'out', 'manifest.json'))).mode & 0o077).toBe(0);
    const pack = await readPack(closed, 'out');
    expect(pack.manifest.inputs.fixtures).toHaveLength(7);
    expect(await readdir(w.scratchRoot)).toEqual([]);
  }, 300_000);

  it('resolves relative paths against INIT_CWD from the process environment when no env is injected', async () => {
    const w = await work();
    vi.stubEnv('INIT_CWD', w.dir);
    try {
      expect(await w.run(['--out', 'out'], { deps: { env: undefined } })).toBe(0);
      expect(w.last().result).toBe('published');
      expect(await readdir(w.dir)).toContain('out');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 300_000);

  it('removes the scratch after a failing derivation and publishes nothing', async () => {
    const w = await work();
    const failing: UnitDerivation = async () => {
      throw new Error('derivation failed');
    };
    const code = await w.run(['--out', 'out'], {
      deps: { derivations: { ...derivations(), 'implement-a': failing } },
    });
    expect(code).toBe(1);
    expect(w.stderr.at(-1)).toBe('derivation failed');
    expect(await readdir(w.scratchRoot)).toEqual([]);
    expect(await readdir(w.dir)).not.toContain('out');
  }, 300_000);

  it('prints no prompt or document text and opens no network, database, Redis or executor', async () => {
    const w = await work(true);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Forbidden network'));
    const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('Forbidden socket');
    });
    try {
      expect(await w.run(['--out', 'out'])).toBe(0);
      expect(await w.run(['--check'], { pack: 'out' })).toBe(0);
      const output = [...w.stdout, ...w.stderr].join('\n');
      expect(output).not.toContain(CANARY);
      expect(output).not.toContain('Requested behavior');
      expect(output).not.toContain('final triage');
      for (const line of w.stdout) expect(() => JSON.parse(line)).not.toThrow();
      expect(fetch).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      for (const service of Object.values(services)) expect(service).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      connect.mockRestore();
    }
  }, 600_000);
});
