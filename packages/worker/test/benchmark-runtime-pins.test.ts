import { randomBytes } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  readPackDirectory,
  sealManifest,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { decodeCaptureRuntime, runtimePinsSchema } from '../src/benchmark/payloads.js';
import { snapshotVendor } from '../src/benchmark/protected-materialize.js';
import { buildCaptureRuntime, type RuntimeEvidence } from '../src/benchmark/runtime-evidence.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import {
  COMPOSER_HASH,
  COMPOSER_IMAGE,
  IMAGE,
  OLD_VENDOR,
  buildPinsPack,
  expectedRuntime,
  fakeDocker,
  linkedVendorDir,
  lockDocument,
  sha,
  treeState,
  vendorDir,
  type BuiltPins,
  type FakeDocker,
  type FakeDockerConfig,
  type PinsOptions,
} from './support/benchmark-runtime-pins-fixture.js';

// The vendor tree is built once; each test gets its own copy (docs/architecture/testing.md).
let vendorTemplate: string;
beforeAll(async () => {
  vendorTemplate = await vendorDir(await mkdtemp(path.join(os.tmpdir(), 'bench-pins-vendor-tpl-')));
});
afterAll(async () => {
  if (vendorTemplate) await rm(vendorTemplate, { recursive: true, force: true });
});
async function copyVendor(): Promise<string> {
  const dir = tempDir('bench-pins-vendor-');
  await cp(vendorTemplate, dir, { recursive: true });
  return dir;
}

afterEach(() => {
  removeTempDirs();
  vi.unstubAllEnvs();
});

const USAGE =
  'usage: bench runtime-pins --pack <abs dir> --vendor-dir <abs dir> --composer-image <sha256:id> --out <abs dir>';
const SUCCESS_KEYS = [
  'packId',
  'inputHash',
  'previousInputHash',
  'runtimeSha256',
  'vendorSha256',
  'previousVendorSha256',
  'php',
  'packages',
];
const PREP = `sha256:${sha('prep')}`;
const evidence: RuntimeEvidence = {
  version: 's4b-runtime-evidence-v1',
  preparationImageId: PREP,
  verificationImageId: IMAGE,
  toolchain: null,
};
const extras = {
  baselineDispatch: {
    provider: {
      id: '00000000-0000-4000-8000-000000000001',
      userId: '00000000-0000-4000-8000-000000000002',
      name: 'codex' as const,
      model: null,
      cliVersion: '1.0.0',
      effortLevel: null,
      rulesContent: '',
      authMode: 'subscription' as const,
    },
    effortLevel: null,
    steeringRequested: false,
    codexAppServer: null,
  },
  toolPolicy: {
    browser: false as const,
    ddev: false as const,
    integrations: [] as [],
    customMcp: [] as [],
    lsp: false as const,
  },
};

interface Env {
  built: BuiltPins;
  vendor: string;
  repo: string;
  outParent: string;
  out: string;
  scratch: string;
  fake: FakeDocker;
  thunks: { n: number };
}
async function mk(
  pins: PinsOptions = {},
  docker: FakeDockerConfig = {},
  vendor?: string,
): Promise<Env> {
  const outParent = tempDir('bench-pins-outp-');
  return {
    built: await buildPinsPack(pins),
    vendor: vendor ?? (await copyVendor()),
    repo: tempDir('bench-pins-repo-'),
    outParent,
    out: path.join(outParent, 'out'),
    scratch: tempDir('bench-pins-scratch-'),
    fake: fakeDocker(docker),
    thunks: { n: 0 },
  };
}
interface Over {
  pack?: string;
  vendor?: string;
  composer?: string;
  out?: string;
}
const argvOf = (e: Env, o: Over = {}) => [
  'runtime-pins',
  '--pack',
  o.pack ?? e.built.dir,
  '--vendor-dir',
  o.vendor ?? e.vendor,
  '--composer-image',
  o.composer ?? COMPOSER_IMAGE,
  '--out',
  o.out ?? e.out,
];
interface ExecOpts {
  argv?: string[];
  runtimePins?: BenchDeps['runtimePins'] | null;
  vendorLimits?: BenchDeps['vendorLimits'];
  repoRoot?: string;
}
async function exec(e: Env, o: ExecOpts = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const runtimePins =
    o.runtimePins === null
      ? undefined
      : (o.runtimePins ?? {
          repoRoot: o.repoRoot ?? e.repo,
          docker: async () => {
            e.thunks.n += 1;
            return e.fake.port;
          },
        });
  const code = await runBenchCommand(o.argv ?? argvOf(e), {
    ...(runtimePins ? { runtimePins } : {}),
    scratchRoot: e.scratch,
    ...(o.vendorLimits ? { vendorLimits: o.vendorLimits } : {}),
    stdout: (l) => stdout.push(l),
    stderr: (l) => stderr.push(l),
  });
  return {
    code,
    stdout,
    stderr,
    lines: stdout.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}
const refusedLine = (code: string) => ({ result: 'refused', code });
const scratchEmpty = async (e: Env) => expect(await readdir(e.scratch)).toEqual([]);

function expectRmAfterEveryRun(fake: FakeDocker) {
  fake.calls.forEach((call, i) => {
    if (call.args[0] !== 'run') return;
    const next = fake.calls[i + 1];
    if (call.cid === undefined || !/^[0-9a-f]{64}$/.test(call.cid)) {
      expect(next?.args[0]).not.toBe('rm');
      return;
    }
    expect(next?.args).toEqual(['rm', '--force', call.cid]);
    expect(next?.opts?.timeoutMs).toBe(30000);
  });
}

/** An exit 3 with one refusal line and nothing else, the watched paths untouched and the scratch gone. */
async function expectRefused(
  e: Env,
  code: string,
  o: ExecOpts & { watch?: string[]; early?: boolean } = {},
) {
  const watch = o.watch ?? [e.outParent];
  const before = await Promise.all(watch.map(treeState));
  const got = await exec(e, o);
  expect(got.lines).toEqual([refusedLine(code)]);
  expect(got.code).toBe(3);
  expect(got.stderr).toEqual([]);
  expect(await Promise.all(watch.map(treeState))).toEqual(before);
  await scratchEmpty(e);
  if (o.early !== false) {
    expect(e.fake.calls).toEqual([]);
    expect(e.thunks.n).toBe(0);
  }
  return got;
}

const SUCCESS_MEASURED = { php: '8.3.36', composerPhar: COMPOSER_HASH };
async function oracleOf(e: Env, php = '8.3.36') {
  const vendorSha256 = (await snapshotVendor(e.vendor)).hash;
  const runtime = expectedRuntime(e.built, { ...SUCCESS_MEASURED, php, vendorSha256 });
  const bytes = Buffer.from(canonicalJson(runtime));
  return { runtime, bytes, sha: sha(bytes), vendorSha256 };
}
async function expectSuccess(e: Env, php = '8.3.36', o: ExecOpts = {}) {
  const got = await exec(e, o);
  expect(got.stderr).toEqual([]);
  expect(got.code).toBe(0);
  expect(got.lines).toHaveLength(1);
  const line = got.lines[0]!;
  expect(line.php).toBe(php);
  return { got, line, oracle: await oracleOf(e, php) };
}
const noLeak = (e: Env, got: { stdout: string[]; stderr: string[] }) => {
  const text = [...got.stdout, ...got.stderr].join('\n');
  for (const needle of [
    ...e.built.markers,
    ...e.built.packageNames,
    e.outParent,
    e.vendor,
    e.built.dir,
    e.scratch,
  ])
    expect(text).not.toContain(needle);
};

describe('T871-D1 input directory identity', () => {
  it.each(['vendor', 'pack'] as const)(
    'refuses output inside an aliased %s input',
    async (kind) => {
      const e = await mk();
      const dir = kind === 'vendor' ? e.vendor : e.built.dir;
      const alias = path.join(tempDir('bench-pins-alias-'), 'alias');
      await symlink(path.dirname(dir), alias);
      const input = path.join(alias, path.basename(dir));
      await expectRefused(e, 'out_unusable', {
        argv: argvOf(e, {
          [kind]: input,
          out: path.join(dir, 'out'),
        }),
        watch: [dir],
      });
    },
  );
});

describe('T871-D2 installed packages', () => {
  const installed = (e: Env) => path.join(e.vendor, 'composer/installed.json');
  const entries = () => {
    const doc = lockDocument();
    return [
      ...(doc.packages as Record<string, unknown>[]),
      ...(doc['packages-dev'] as Record<string, unknown>[]),
    ];
  };
  it.each([
    ['version drift', () => entries().map((p, i) => (i === 0 ? { ...p, version: '9.9.9' } : p))],
    ['missing package', () => entries().slice(1)],
    ['extra package', () => [...entries(), { name: 'extra/package', version: '1.0.0' }]],
    ['duplicate package', () => [...entries(), entries()[0]]],
    ['malformed package', () => [...entries(), { name: 'bad/package' }]],
  ] as const)('refuses %s', async (_label, packages) => {
    const e = await mk();
    await writeFile(installed(e), JSON.stringify({ packages: packages(), dev: true }));
    await expectRefused(e, 'vendor_lock_mismatch');
  });
  it.each(['missing', 'invalid-json', 'invalid-shape', 'symlink', 'directory'] as const)(
    'refuses %s installed.json',
    async (kind) => {
      const e = await mk();
      await rm(installed(e));
      if (kind === 'invalid-json') await writeFile(installed(e), '{');
      if (kind === 'invalid-shape') await writeFile(installed(e), '{}');
      if (kind === 'symlink') {
        const external = path.join(tempDir('bench-pins-installed-'), 'installed.json');
        await writeFile(external, JSON.stringify({ packages: entries() }));
        await symlink(external, installed(e));
      }
      if (kind === 'directory') await mkdir(installed(e));
      await expectRefused(e, 'vendor_lock_mismatch');
    },
  );
  it('refuses a no-dev install when the lock also pins dev packages', async () => {
    const e = await mk();
    await writeFile(
      installed(e),
      JSON.stringify({ packages: lockDocument().packages, dev: false, 'dev-package-names': [] }),
    );
    await expectRefused(e, 'vendor_lock_mismatch');
  });
  it.each(['composer-2', 'composer-1'] as const)('preserves matching %s hashes', async (format) => {
    const e = await mk();
    if (format === 'composer-1') await writeFile(installed(e), JSON.stringify(entries()));
    const before = await oracleOf(e);
    const { line } = await expectSuccess(e);
    expect(line.runtimeSha256).toBe(before.sha);
    expect(line.vendorSha256).toBe(before.vendorSha256);
  });
  it('accepts a no-dev install when the lock has no dev packages', async () => {
    const doc: Record<string, unknown> = { ...lockDocument(), 'packages-dev': [] };
    const e = await mk({ lockDocument: doc });
    await writeFile(
      installed(e),
      JSON.stringify({ packages: doc.packages, dev: false, 'dev-package-names': [] }),
    );
    await expectSuccess(e);
  });
});

describe('T871-D3 daemon diagnosis', () => {
  it('keeps an absent image as image_absent when the daemon probe succeeds', async () => {
    const e = await mk({}, { present: [] });
    await expectRefused(e, 'image_absent', { early: false });
    expect(e.fake.calls.map((call) => call.args)).toEqual([
      ['image', 'inspect', '--format', '{{.Id}}', IMAGE],
      ['version', '--format', '{{.Server.Version}}'],
    ]);
  });
  it('probes the daemon after an inspect rejection without reading its diagnostic', async () => {
    const e = await mk();
    const calls: string[][] = [];
    const port: typeof e.fake.port = async (args) => {
      calls.push(args);
      if (args[0] === 'image') throw new Error('private daemon diagnostic');
      return { exitCode: 0, stdout: '26.0.0', stderr: '', timedOut: false };
    };
    await expectRefused(e, 'image_absent', {
      runtimePins: { repoRoot: e.repo, docker: async () => port },
      early: false,
    });
    expect(calls.map((args) => args[0])).toEqual(['image', 'version']);
  });
  it.each(['exit', 'throw', 'timeout', 'limited'] as const)(
    'reports an unavailable daemon on %s',
    async (failure) => {
      const e = await mk();
      const port: typeof e.fake.port = async () => {
        if (failure === 'throw') throw new Error('private daemon diagnostic');
        return {
          exitCode: failure === 'exit' ? 1 : 0,
          stdout: '',
          stderr: 'private daemon diagnostic',
          timedOut: failure === 'timeout',
          outputLimited: failure === 'limited',
        };
      };
      const got = await expectRefused(e, 'docker_unavailable', {
        runtimePins: { repoRoot: e.repo, docker: async () => port },
        early: false,
      });
      expect(JSON.stringify(got)).not.toContain('private daemon diagnostic');
    },
  );
});

describe('premise and fixtures', () => {
  it.each([
    ['phpVersion 8.3', { phpVersion: '8.3' }],
    ['php 8.3.36', { phpVersion: undefined, php: '8.3.36' }],
  ])('P0 the existing consumer rejects the old pin shape (%s)', async (_n, opts) => {
    const built = await buildPinsPack(opts);
    expect(() => buildCaptureRuntime(built.oldRuntime, evidence, [PREP, IMAGE], extras)).toThrow(
      /Existing runtime pins incomplete/,
    );
  });

  it('F0 fixtures are sound', async () => {
    const e = await mk({ phpVersion: '8.3', php: '8.3.36' });
    const pack = await readPackDirectory(e.built.parent, e.built.name);
    expect(() => validatePack(pack)).not.toThrow();
    const files = pack.manifest.inputs.files.map((f) => f.path).sort();
    expect(files).toEqual(['composer.json', 'composer.lock']);
    const lockRef = pack.manifest.inputs.files.find((f) => f.path === 'composer.lock')!;
    const lockBytes = pack.objects.get(lockRef.sha256)!;
    expect((e.built.oldRuntime as Record<string, unknown>).composerLockSha256).toBe(sha(lockBytes));
    const lock = JSON.parse(lockBytes.toString('utf8')) as Record<string, { name: string }[]>;
    expect(lock.packages).toHaveLength(2);
    expect(lock['packages-dev']).toHaveLength(1);
    for (const key of Object.values(pack.manifest.key)) {
      const text = pack.objects.get(key.sha256)!.toString('utf8');
      expect(() => JSON.parse(text)).toThrow();
      expect(e.built.markers.some((m) => text.includes(m))).toBe(true);
    }
    expect(new Set(e.built.markers).size).toBe(5);

    const vendorSha256 = (await snapshotVendor(e.vendor)).hash;
    expect(vendorSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(vendorSha256).not.toBe(OLD_VENDOR);
    const oracle = expectedRuntime(e.built, { ...SUCCESS_MEASURED, vendorSha256 });
    expect(oracle.packages.map((p) => p.package)).toEqual([
      'Acme/dev',
      'acme-tools/core',
      'acme/zeta',
    ]);
    expect(oracle.packages.map((p) => [p.distReference, p.sourceReference === null])).toEqual([
      [expect.stringMatching(/^[0-9a-f]{40}$/), true],
      [null, false],
      [expect.stringMatching(/^[0-9a-f]{40}$/), false],
    ]);
    const built = decodeCaptureRuntime(
      buildCaptureRuntime(oracle, evidence, [PREP, IMAGE], extras),
    );
    expect(built.php).toBe('8.3.36');

    const calls = e.fake;
    const probe = tempDir('bench-pins-probe-');
    const inspected = await calls.port(['image', 'inspect', '--format', '{{.Id}}', IMAGE]);
    expect([inspected.exitCode, inspected.stdout]).toEqual([0, `${IMAGE}\n`]);
    expect((await calls.port(['image', 'inspect', '--format', '{{.Id}}', PREP])).exitCode).toBe(1);
    const cidfile = path.join(probe, 'cid');
    const run = await calls.port([
      'run',
      '--cidfile',
      cidfile,
      '--entrypoint',
      'php',
      IMAGE,
      '-r',
      'x',
    ]);
    expect(run.stdout).toBe('8.3.36');
    expect((await readFile(cidfile, 'utf8')).length).toBe(64);
    const sh = await calls.port([
      'run',
      '--cidfile',
      path.join(probe, 'cid2'),
      '--entrypoint',
      'sh',
      COMPOSER_IMAGE,
      '-c',
      'x',
    ]);
    expect(sh.stdout).toBe(`${COMPOSER_HASH}  /usr/bin/composer\n`);
    expect(calls.cids[0]).not.toBe(calls.cids[1]);
    expect((await calls.port(['rm', '--force', calls.cids[0]!])).exitCode).toBe(0);
  });
});

describe('bench runtime-pins success', () => {
  it('C1 rewrites only the runtime object and prints the eight-key line', async () => {
    const e = await mk();
    const inputBefore = await treeState(e.built.dir);
    const { got, line, oracle } = await expectSuccess(e);
    expect(Object.keys(line)).toEqual(SUCCESS_KEYS);
    const out = await readPackDirectory(e.outParent, 'out');
    expect(() => validatePack(out)).not.toThrow();
    const input = e.built.pack;
    const newRef = { sha256: oracle.sha, bytes: oracle.bytes.length };
    expect(line).toEqual({
      packId: input.manifest.packId,
      inputHash: out.manifest.inputHash,
      previousInputHash: input.manifest.inputHash,
      runtimeSha256: oracle.sha,
      vendorSha256: oracle.vendorSha256,
      previousVendorSha256: OLD_VENDOR,
      php: '8.3.36',
      packages: 3,
    });
    expect(line.inputHash).not.toBe(line.previousInputHash);
    const expectedManifest = sealManifest({
      ...input.manifest,
      inputs: { ...input.manifest.inputs, runtime: newRef },
    });
    expect(canonicalJson(out.manifest)).toBe(canonicalJson(expectedManifest));
    expect(out.manifest.keyHash).toBe(input.manifest.keyHash);
    expect(out.manifest.inputHash).toBe(expectedManifest.inputHash);
    const runtimeBytes = out.objects.get(oracle.sha)!;
    expect(JSON.parse(runtimeBytes.toString('utf8'))).toEqual(oracle.runtime);
    expect(runtimeBytes.equals(oracle.bytes)).toBe(true);
    expect(out.objects.has(e.built.oldRuntimeSha)).toBe(false);
    expect(out.objects.size).toBe(input.objects.size);
    for (const [hash, bytes] of input.objects) {
      if (hash === e.built.oldRuntimeSha) continue;
      expect(out.objects.get(hash)?.equals(bytes)).toBe(true);
    }
    expect(await treeState(e.built.dir)).toEqual(inputBefore);
    noLeak(e, got);
    await scratchEmpty(e);
  });

  it('C1 null references stay null, a previous vendor hash that is not hex is null', async () => {
    const e = await mk({ oldVendorSha: 'not-a-hash' });
    const { line, oracle } = await expectSuccess(e);
    expect(line.previousVendorSha256).toBeNull();
    const out = await readPackDirectory(e.outParent, 'out');
    const runtime = JSON.parse(out.objects.get(oracle.sha)!.toString('utf8')) as {
      packages: { distReference: string | null; sourceReference: string | null }[];
    };
    expect(runtime.packages.map((p) => p.distReference === null)).toEqual([false, true, false]);
    expect(runtime.packages.map((p) => p.sourceReference === null)).toEqual([true, false, false]);
  });

  it.each([
    ['php equal to the measured version', { phpVersion: undefined, php: '8.3.36' }],
    ['no php claim at all', { phpVersion: undefined }],
    ['both keys present and consistent', { phpVersion: '8.3', php: '8.3.36' }],
  ])('C2 succeeds with %s', async (_n, pins) => {
    const e = await mk(pins);
    const { oracle } = await expectSuccess(e);
    const out = await readPackDirectory(e.outParent, 'out');
    expect(out.manifest.inputs.runtime.sha256).toBe(oracle.sha);
    expect(out.objects.get(oracle.sha)!.equals(oracle.bytes)).toBe(true);
  });

  it('C2 a measured version with a suffix is written as measured, whitespace trimmed', async () => {
    const e = await mk({ phpVersion: undefined }, { php: { stdout: '8.3.36-1+deb12u1\n' } });
    const { oracle } = await expectSuccess(e, '8.3.36-1+deb12u1');
    expect(oracle.runtime.php).toBe('8.3.36-1+deb12u1');
    const out = await readPackDirectory(e.outParent, 'out');
    expect(out.objects.get(oracle.sha)!.equals(oracle.bytes)).toBe(true);
  });
});

describe('best effort and optional pins', () => {
  it.each([
    ['rm throws', { rm: { throws: true } }],
    ['rm exits 1', { rm: { exitCode: 1 } }],
  ])('C12 a successful run survives when %s', async (_n, docker) => {
    const e = await mk({}, docker);
    const { got, line, oracle } = await expectSuccess(e);
    expect(Object.keys(line)).toEqual(SUCCESS_KEYS);
    const out = await readPackDirectory(e.outParent, 'out');
    expect(out.manifest.inputs.runtime.sha256).toBe(oracle.sha);
    expect(out.objects.get(oracle.sha)!.equals(oracle.bytes)).toBe(true);
    expect(e.fake.calls.filter((c) => c.args[0] === 'rm')).toHaveLength(2);
    noLeak(e, got);
  });

  it.each([
    ['rm throws', { rm: { throws: true } }],
    ['rm exits 1', { rm: { exitCode: 1 } }],
  ])('C12 a failing composer run still prints docker_failed when %s', async (_n, docker) => {
    const e = await mk({}, { ...docker, composer: { exitCode: 1 } });
    await expectRefused(e, 'docker_failed', { early: false });
    expect(e.fake.calls.filter((c) => c.args[0] === 'rm')).toHaveLength(2);
  });

  it('C13 an old runtime without a vendorSha256 member succeeds with a null previous hash', async () => {
    const e = await mk({ drop: ['vendorSha256'] });
    const { line, oracle } = await expectSuccess(e);
    expect(line.previousVendorSha256).toBeNull();
    expect(line.vendorSha256).toBe(oracle.vendorSha256);
  });

  it('C14 old pins in reverse lock order still give packages sorted by name', async () => {
    const e = await mk({ oldPackages: (d) => [...d].reverse() });
    const { oracle } = await expectSuccess(e);
    const out = await readPackDirectory(e.outParent, 'out');
    expect(out.objects.get(oracle.sha)!.equals(oracle.bytes)).toBe(true);
    const names = (oracle.runtime.packages as { package: string }[]).map((p) => p.package);
    expect(names).toEqual(['Acme/dev', 'acme-tools/core', 'acme/zeta']);
  });
});

describe('php claim rule', () => {
  const accepted = ['8.3', '8.3.36', '8'];
  const refused = ['8.3.3', '8.4', '8.3.36.1', '', 'TODO_S4b'];
  const cases = (claims: string[]) =>
    claims.flatMap((claim) => [
      [claim, 'phpVersion'],
      [claim, 'php'],
    ]) as [string, 'phpVersion' | 'php'][];

  it.each(cases(accepted))('C3 accepts claim %j in %s', async (claim, key) => {
    const e = await mk({ phpVersion: undefined, [key]: claim });
    const { oracle } = await expectSuccess(e);
    const out = await readPackDirectory(e.outParent, 'out');
    expect(out.objects.get(oracle.sha)!.equals(oracle.bytes)).toBe(true);
  });

  const expectPhpMismatch = async (e: Env) => {
    await expectRefused(e, 'php_mismatch', { early: false });
    expect(e.fake.runs.map((r) => r.args[r.args.indexOf('--entrypoint') + 1])).toEqual(['php']);
    expectRmAfterEveryRun(e.fake);
  };
  it.each(cases(refused))('C3 refuses claim %j in %s as php_mismatch', async (claim, key) => {
    await expectPhpMismatch(await mk({ phpVersion: undefined, [key]: claim }));
  });
  it.each(
    [8.3, null, ['8.3'], {}, true].flatMap((claim) => [
      [claim, 'phpVersion'],
      [claim, 'php'],
    ]) as [unknown, 'phpVersion' | 'php'][],
  )('C3 refuses the non-string claim %j in %s as php_mismatch', async (claim, key) => {
    await expectPhpMismatch(await mk({ phpVersion: undefined, [key]: claim }));
  });
  it.each([
    ['phpVersion good, php bad', { phpVersion: '8.3', php: '8.4' }],
    ['phpVersion bad, php good', { phpVersion: '8.4', php: '8.3.36' }],
    ['both present, the longer one is not a dot boundary', { phpVersion: '8.3', php: '8.3.3' }],
  ])('C3 refuses when both keys are present and one is bad (%s)', async (_n, pins) => {
    await expectPhpMismatch(await mk(pins));
  });
});

describe('idempotence', () => {
  it('C4 running the tool on its own output changes nothing, and runs are deterministic', async () => {
    const e = await mk();
    const first = await expectSuccess(e);
    const secondParent = tempDir('bench-pins-outp2-');
    const second = await exec(e, {
      argv: argvOf(e, { pack: e.out, out: path.join(secondParent, 'out') }),
    });
    expect(second.code).toBe(0);
    expect(second.stderr).toEqual([]);
    const line = second.lines[0]!;
    expect(line.previousInputHash).toBe(first.line.inputHash);
    expect(line.inputHash).toBe(first.line.inputHash);
    expect(line.previousInputHash).toBe(line.inputHash);
    expect(line.runtimeSha256).toBe(first.line.runtimeSha256);
    expect(line.previousVendorSha256).toBe(first.line.vendorSha256);
    const a = await readPackDirectory(e.outParent, 'out');
    const b = await readPackDirectory(secondParent, 'out');
    expect(b.objects.get(first.oracle.sha)!.equals(a.objects.get(first.oracle.sha)!)).toBe(true);
    expect(await treeState(path.join(secondParent, 'out'))).toEqual(await treeState(e.out));

    const thirdParent = tempDir('bench-pins-outp3-');
    const third = await exec(e, { argv: argvOf(e, { out: path.join(thirdParent, 'out') }) });
    expect(third.code).toBe(0);
    expect(await treeState(path.join(thirdParent, 'out'))).toEqual(await treeState(e.out));
  });
});

describe('refusals decided before docker', () => {
  type Scenario = () => Promise<{ e: Env; o?: ExecOpts; watch?: (e: Env) => string[] }>;
  const withPins =
    (pins: PinsOptions): Scenario =>
    async () => ({ e: await mk(pins) });
  const table: [string, string, Scenario][] = [
    ['lock bytes differ from the pinned sha', 'lock_mismatch', withPins({ lockSha: sha('other') })],
    ['lock absent from the files', 'lock_unreadable', withPins({ lock: 'absent' })],
    ['lock only at a nested path', 'lock_unreadable', withPins({ lock: 'nested-only' })],
    ['lock is not JSON', 'lock_unreadable', withPins({ lock: 'invalid-json' })],
    ['lock repeats a package name', 'lock_unreadable', withPins({ lock: 'duplicate-names' })],
    ['lock has no packages member', 'lock_unreadable', withPins({ lock: 'no-packages' })],
    ['lock entry with an empty name', 'lock_unreadable', withPins({ lock: 'empty-name' })],
    [
      'a lock package missing from the old pins',
      'packages_mismatch',
      withPins({ oldPackages: (d) => d.slice(1) }),
    ],
    [
      'an old pin not in the lock',
      'packages_mismatch',
      withPins({
        oldPackages: (d) => [
          ...d,
          { package: 'extra/pin', version: '1.0.0', contentSha256: sha('x') },
        ],
      }),
    ],
    [
      'a version that differs',
      'packages_mismatch',
      withPins({
        oldPackages: (d) => d.map((p, i) => (i === 0 ? { ...p, version: '9.9.9' } : p)),
      }),
    ],
    ['no image pin', 'runtime_unreadable', withPins({ drop: ['image'] })],
    ['bad image pin', 'runtime_unreadable', withPins({ image: 'sha256:xyz' })],
    ['image pin by tag', 'runtime_unreadable', withPins({ image: 'composer:2' })],
    ['bad lock sha pin', 'runtime_unreadable', withPins({ lockSha: 'abc' })],
    ['packages is not an array', 'runtime_unreadable', withPins({ oldPackages: () => 'nope' })],
    [
      'a package entry without contentSha256',
      'runtime_unreadable',
      withPins({ oldPackages: (d) => d.map(({ contentSha256: _c, ...rest }) => rest) }),
    ],
    [
      'a package entry with a short contentSha256',
      'runtime_unreadable',
      withPins({ oldPackages: (d) => d.map((p) => ({ ...p, contentSha256: 'abc' })) }),
    ],
    [
      'repeated names in the old pins',
      'runtime_unreadable',
      withPins({ oldPackages: (d) => [...d, d[0]!] }),
    ],
    ['runtime is an array', 'runtime_unreadable', withPins({ rawRuntime: [1, 2] })],
    ['runtime is a string', 'runtime_unreadable', withPins({ rawRuntime: 'runtime' })],
    ['runtime is null', 'runtime_unreadable', withPins({ rawRuntime: null })],
    ['a capture member', 'already_captured', withPins({ extra: { capture: { done: true } } })],
    [
      'a vendor dir holding a symlink',
      'unsafe_tree',
      async () => ({ e: await mk({}, {}, await linkedVendorDir()) }),
    ],
    [
      'a vendor tree over the entry limit',
      'limit',
      async () => ({ e: await mk(), o: { vendorLimits: { entries: 1 } } }),
    ],
    [
      'out inside the repository',
      'out_inside_repo',
      async () => {
        const e = await mk();
        const inside = path.join(e.repo, 'results');
        await mkdir(inside);
        return { e, o: { argv: argvOf(e, { out: path.join(inside, 'out') }) } };
      },
    ],
    [
      'out directly under the repository root',
      'out_inside_repo',
      async () => {
        const e = await mk();
        return { e, o: { argv: argvOf(e, { out: path.join(e.repo, 'out') }) } };
      },
    ],
    [
      'out an ancestor of the repository',
      'out_inside_repo',
      async () => {
        const e = await mk();
        const repo = path.join(e.out, 'repo');
        await mkdir(repo, { recursive: true });
        return { e, o: { repoRoot: repo } };
      },
    ],
    [
      'out is an existing file',
      'out_not_empty',
      async () => {
        const e = await mk();
        await writeFile(e.out, 'occupied');
        return { e };
      },
    ],
    [
      'out is a non-empty directory',
      'out_not_empty',
      async () => {
        const e = await mk();
        await mkdir(e.out);
        await writeFile(path.join(e.out, 'old.txt'), 'old');
        return { e };
      },
    ],
    [
      'out parent is missing',
      'out_unusable',
      async () => {
        const e = await mk();
        const grand = tempDir('bench-pins-grand-');
        return {
          e,
          o: { argv: argvOf(e, { out: path.join(grand, 'missing', 'out') }) },
          watch: () => [grand],
        };
      },
    ],
    [
      'a symlink in the out parent chain',
      'out_unusable',
      async () => {
        const e = await mk();
        const grand = tempDir('bench-pins-grand-');
        await mkdir(path.join(grand, 'real'));
        await symlink(path.join(grand, 'real'), path.join(grand, 'link'));
        return {
          e,
          o: { argv: argvOf(e, { out: path.join(grand, 'link', 'out') }) },
          watch: () => [grand],
        };
      },
    ],
    [
      'the out parent itself is a symlink',
      'out_unusable',
      async () => {
        const e = await mk();
        const link = path.join(tempDir('bench-pins-grand-'), 'link');
        await symlink(e.outParent, link);
        return {
          e,
          o: { argv: argvOf(e, { out: path.join(link, 'out') }) },
          watch: (env) => [env.outParent],
        };
      },
    ],
    [
      'out inside the input pack directory',
      'out_unusable',
      async () => {
        const e = await mk();
        return {
          e,
          o: { argv: argvOf(e, { out: path.join(e.built.dir, 'sub') }) },
          watch: (env) => [env.built.dir],
        };
      },
    ],
    [
      'out inside the vendor directory',
      'out_unusable',
      async () => {
        const e = await mk();
        return {
          e,
          o: { argv: argvOf(e, { out: path.join(e.vendor, 'sub') }) },
          watch: (env) => [env.vendor],
        };
      },
    ],
    [
      'out equal to the pack directory',
      'out_unusable',
      async () => {
        const e = await mk();
        return {
          e,
          o: { argv: argvOf(e, { out: e.built.dir }) },
          watch: (env) => [env.built.dir],
        };
      },
    ],
    [
      'out equal to the vendor directory',
      'out_unusable',
      async () => {
        const e = await mk();
        return {
          e,
          o: { argv: argvOf(e, { out: e.vendor }) },
          watch: (env) => [env.vendor],
        };
      },
    ],
    [
      'out deeper inside the input pack',
      'out_unusable',
      async () => {
        const e = await mk();
        return {
          e,
          o: { argv: argvOf(e, { out: path.join(e.built.dir, 'objects', 'sha256', 'x') }) },
          watch: (env) => [env.built.dir],
        };
      },
    ],
    [
      'an out leaf name with a space',
      'out_unusable',
      async () => {
        const e = await mk();
        return { e, o: { argv: argvOf(e, { out: path.join(e.outParent, 'has space') }) } };
      },
    ],
    [
      'an out leaf name starting with a dot',
      'out_unusable',
      async () => {
        const e = await mk();
        return { e, o: { argv: argvOf(e, { out: path.join(e.outParent, '.hidden') }) } };
      },
    ],
  ];
  it.each(table)('C5 refuses %s with %s and no docker call', async (_n, code, scenario) => {
    const { e, o, watch } = await scenario();
    await expectRefused(e, code, { ...o, watch: watch?.(e) });
  });

  it('C5 a sibling directory whose name only starts like the repository is outside it', async () => {
    const e = await mk();
    const sibling = path.join(path.dirname(e.repo), `${path.basename(e.repo)}-sibling`);
    await mkdir(sibling);
    try {
      const { got } = await expectSuccess(e, '8.3.36', {
        argv: argvOf(e, { out: path.join(sibling, 'out') }),
      });
      expect(got.code).toBe(0);
    } finally {
      await rm(sibling, { recursive: true, force: true });
    }
  });

  it('C5 a sibling whose name only starts like the input pack or vendor directory is outside it', async () => {
    const e = await mk();
    const packSibling = `${e.built.dir}-sibling`;
    const vendorSibling = `${e.vendor}-sibling`;
    try {
      await expectSuccess(e, '8.3.36', { argv: argvOf(e, { out: packSibling }) });
      await expectSuccess(e, '8.3.36', { argv: argvOf(e, { out: vendorSibling }) });
    } finally {
      await rm(packSibling, { recursive: true, force: true });
      await rm(vendorSibling, { recursive: true, force: true });
    }
  });

  it('C5 an existing empty --out directory is replaced by the pack', async () => {
    const e = await mk();
    await mkdir(e.out);
    await expectSuccess(e);
  });

  for (const [name, replace] of [
    ['a file', (out: string) => writeFile(out, 'keep')],
    ['another empty directory', (out: string) => mkdir(out)],
  ] as const)
    it(`C5 an empty --out replaced by ${name} during the probes is kept and the write refuses`, async () => {
      let swapped = false;
      const e = await mk(
        {},
        {
          onRun: async () => {
            if (swapped) return;
            swapped = true;
            // Created before the original goes, so it can never reuse the original's inode.
            await replace(`${e.out}.new`);
            await rm(e.out, { recursive: true });
            await rename(`${e.out}.new`, e.out);
          },
        },
      );
      await mkdir(e.out);
      const got = await exec(e);
      expect(got.lines).toEqual([refusedLine('out_publish_failed')]);
      expect(got.code).toBe(3);
      expect(swapped).toBe(true);
      if (name === 'a file') expect(await readFile(e.out, 'utf8')).toBe('keep');
      else expect(await readdir(e.out)).toEqual([]);
      await scratchEmpty(e);
    });

  const flagCases: [string, (e: Env) => string[]][] = [
    ['a relative --pack', (e) => argvOf(e, { pack: 'rel/pack' })],
    ['a relative --vendor-dir', (e) => argvOf(e, { vendor: 'rel/vendor' })],
    ['a relative --out', (e) => argvOf(e, { out: 'rel/out' })],
    ['a short --composer-image', (e) => argvOf(e, { composer: 'sha256:abc' })],
    ['a --composer-image without the prefix', (e) => argvOf(e, { composer: 'a'.repeat(64) })],
    ['an uppercase --composer-image', (e) => argvOf(e, { composer: `sha256:${'A'.repeat(64)}` })],
    ['a missing --pack', (e) => without(argvOf(e), '--pack')],
    ['a missing --vendor-dir', (e) => without(argvOf(e), '--vendor-dir')],
    ['a missing --composer-image', (e) => without(argvOf(e), '--composer-image')],
    ['a missing --out', (e) => without(argvOf(e), '--out')],
    ['a repeated --pack', (e) => [...argvOf(e), '--pack', e.built.dir]],
    ['a repeated --out', (e) => [...argvOf(e), '--out', e.out]],
  ];
  const without = (argv: string[], flag: string) => {
    const at = argv.indexOf(flag);
    return [...argv.slice(0, at), ...argv.slice(at + 2)];
  };
  it.each(flagCases)('C5 is a usage error for %s', async (_n, build) => {
    const e = await mk();
    const before = await treeState(e.outParent);
    const got = await exec(e, { argv: build(e) });
    expect(got.code).toBe(2);
    expect(got.stdout).toEqual([]);
    expect(got.stderr).toEqual([USAGE]);
    expect(await treeState(e.outParent)).toEqual(before);
    expect(e.fake.calls).toEqual([]);
    expect(e.thunks.n).toBe(0);
  });
});

describe('refusals after docker starts', () => {
  const MISSING_ID = `sha256:${'f'.repeat(64)}`;
  const absent: [string, FakeDockerConfig][] = [
    ['the old image is not present', { present: [COMPOSER_IMAGE] }],
    ['the composer image is not present', { present: [IMAGE] }],
    ['inspect exits 1 for the old image', { inspect: { [IMAGE]: { exitCode: 1 } } }],
    ['inspect exits 1 for the composer image', { inspect: { [COMPOSER_IMAGE]: { exitCode: 1 } } }],
    ['inspect times out', { inspect: { [IMAGE]: { timedOut: true } } }],
    ['inspect answers another id', { inspect: { [IMAGE]: { stdout: `${MISSING_ID}\n` } } }],
    ['inspect answers nothing with exit 0', { inspect: { [COMPOSER_IMAGE]: { stdout: '' } } }],
  ];
  it.each(absent)('C6 image_absent when %s', async (_n, docker) => {
    const e = await mk({}, docker);
    await expectRefused(e, 'image_absent', { early: false });
    expect(e.fake.runs).toEqual([]);
  });

  const failed: [string, FakeDockerConfig][] = [
    ['the php run exits 1', { php: { exitCode: 1 } }],
    ['the php run exits null', { php: { exitCode: null } }],
    ['the php run times out', { php: { timedOut: true } }],
    ['the php output is limited', { php: { outputLimited: true } }],
    ['the php version is garbage', { php: { stdout: 'not a version' } }],
    ['the php version is empty', { php: { stdout: '' } }],
    ['the php version has two parts', { php: { stdout: '8.3' } }],
    ['the php version has a banner line', { php: { stdout: 'PHP\n8.3.36' } }],
    ['the composer run exits 1', { composer: { exitCode: 1 } }],
    ['the composer run times out', { composer: { timedOut: true } }],
    ['the composer output is limited', { composer: { outputLimited: true } }],
    [
      'composer prints two lines',
      { composer: { stdout: `${COMPOSER_HASH}  /usr/bin/composer\n${COMPOSER_HASH}  /x\n` } },
    ],
    [
      'the composer hash is 63 hex',
      { composer: { stdout: `${'a'.repeat(63)}  /usr/bin/composer\n` } },
    ],
    [
      'the composer hash is uppercase',
      { composer: { stdout: `${'A'.repeat(64)}  /usr/bin/composer\n` } },
    ],
    ['the composer output is empty', { composer: { stdout: '' } }],
  ];
  it.each(failed)('C6 docker_failed when %s', async (_n, docker) => {
    const e = await mk({ phpVersion: undefined }, docker);
    await expectRefused(e, 'docker_failed', { early: false });
    expectRmAfterEveryRun(e.fake);
    expect(e.fake.runs.length).toBeGreaterThan(0);
  });

  it('C6 php_mismatch leaves the composer run unstarted and the php container removed', async () => {
    const e = await mk({ phpVersion: '8.3' }, { phpVersion: '8.4.1' });
    await expectRefused(e, 'php_mismatch', { early: false });
    expect(e.fake.runs).toHaveLength(1);
    expect(e.fake.cids).toHaveLength(1);
    expectRmAfterEveryRun(e.fake);
  });

  it('C6 docker_unavailable when creating the docker port throws', async () => {
    const e = await mk();
    await expectRefused(e, 'docker_unavailable', {
      early: false,
      runtimePins: {
        repoRoot: e.repo,
        docker: async () => {
          throw new Error('no socket');
        },
      },
    });
    expect(e.fake.calls).toEqual([]);
  });

  it('C6 a run whose cidfile was never written is not followed by an rm', async () => {
    const e = await mk({}, { php: { cid: 'omit' } });
    await expectSuccess(e);
    expect(e.fake.calls.filter((c) => c.args[0] === 'rm')).toHaveLength(1);
    expectRmAfterEveryRun(e.fake);
  });

  it.each([
    ['text that is not an id', 'not-an-id'],
    ['uppercase hex', 'A'.repeat(64)],
    ['65 hex characters', 'a'.repeat(65)],
    ['63 hex characters', 'a'.repeat(63)],
  ])('C6 a cidfile holding %s is not passed to rm', async (_n, content) => {
    const e = await mk({}, { php: { cid: content } });
    await expectSuccess(e);
    expect(e.fake.calls.filter((c) => c.args[0] === 'rm').map((c) => c.args[2])).not.toContain(
      content,
    );
    expectRmAfterEveryRun(e.fake);
  });
});

describe('docker argv', () => {
  const FORBIDDEN = [
    '-v',
    '--volume',
    '--mount',
    '--privileged',
    '--publish',
    '-p',
    '--env',
    '-e',
    '--add-host',
    '--pid',
    '--ipc',
    '--device',
    '--cap-add',
  ];
  const hardening = (cidfile: string, entry: string, image: string, tail: string[]) => [
    'run',
    '--rm',
    '--pull',
    'never',
    '--cidfile',
    cidfile,
    '--label',
    'haive.benchmark.owner=runtime-pins',
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '64',
    '--memory',
    '256m',
    '--user',
    '65534:65534',
    '--entrypoint',
    entry,
    image,
    ...tail,
  ];

  it('C7 pins the call order, the sandbox flags and the container removal', async () => {
    const e = await mk();
    await expectSuccess(e);
    const calls = e.fake.calls;
    expect(calls.map((c) => c.args[0])).toEqual(['image', 'image', 'run', 'rm', 'run', 'rm']);
    expect(calls[0]!.args).toEqual(['image', 'inspect', '--format', '{{.Id}}', IMAGE]);
    expect(calls[1]!.args).toEqual(['image', 'inspect', '--format', '{{.Id}}', COMPOSER_IMAGE]);
    expect(calls[0]!.opts?.timeoutMs).toBe(30000);
    expect(calls[1]!.opts?.timeoutMs).toBe(30000);
    const [php, , composer] = [calls[2]!, calls[3]!, calls[4]!];
    expect(php.args).toEqual(hardening(php.cidfile!, 'php', IMAGE, ['-r', 'echo PHP_VERSION;']));
    expect(composer.args).toEqual(
      hardening(composer.cidfile!, 'sh', COMPOSER_IMAGE, [
        '-c',
        'p=$(command -v composer) && sha256sum "$p"',
      ]),
    );
    for (const run of [php, composer]) {
      expect(run.opts?.timeoutMs).toBe(60000);
      expect(run.opts?.env).toBeUndefined();
      for (const flag of FORBIDDEN) expect(run.args).not.toContain(flag);
      expect(run.args.filter((a) => a === '--network')).toHaveLength(1);
      expect(run.args.some((a) => a.startsWith('--network=') || a.startsWith('-v'))).toBe(false);
      expect(path.isAbsolute(run.cidfile!)).toBe(true);
      expect(run.cidfile!.startsWith(`${e.scratch}${path.sep}`)).toBe(true);
      expect(run.cidExisted).toBe(false);
      expect(run.cidDirMode).toBe(0o700);
    }
    expect(php.cidfile).not.toBe(composer.cidfile);
    expect(php.cid).not.toBe(composer.cid);
    expect(calls[3]!.args).toEqual(['rm', '--force', php.cid!]);
    expect(calls[5]!.args).toEqual(['rm', '--force', composer.cid!]);
    expect(calls[3]!.opts?.timeoutMs).toBe(30000);
    expect(calls[5]!.opts?.timeoutMs).toBe(30000);
    await scratchEmpty(e);
  });

  it('C7 inspects one image once when the composer image is the runtime image', async () => {
    const e = await mk({}, { present: [IMAGE] });
    await expectSuccess(e, '8.3.36', { argv: argvOf(e, { composer: IMAGE }) });
    expect(e.fake.calls.map((c) => c.args[0])).toEqual(['image', 'run', 'rm', 'run', 'rm']);
    expect(e.fake.runs[1]!.args).toContain(IMAGE);
  });

  it('C7 removes the container after a failed run, by the id the cidfile held', async () => {
    const e = await mk({ phpVersion: undefined }, { composer: { exitCode: 1 } });
    await expectRefused(e, 'docker_failed', { early: false });
    expect(e.fake.calls.map((c) => c.args[0])).toEqual([
      'image',
      'image',
      'run',
      'rm',
      'run',
      'rm',
    ]);
    expect(e.fake.calls[5]!.args).toEqual(['rm', '--force', e.fake.cids[1]!]);
  });
});

describe('key blindness', () => {
  it('C8 never parses, prints or alters a key object', async () => {
    const e = await mk();
    const { got } = await expectSuccess(e);
    noLeak(e, got);
    const calls = JSON.stringify(e.fake.calls);
    for (const marker of e.built.markers) expect(calls).not.toContain(marker);
    const out = await readPackDirectory(e.outParent, 'out');
    expect(out.manifest.key).toEqual(e.built.pack.manifest.key);
    for (const ref of Object.values(e.built.pack.manifest.key)) {
      expect(out.objects.get(ref.sha256)?.equals(e.built.pack.objects.get(ref.sha256)!)).toBe(true);
      const raw = await readFile(path.join(e.out, 'objects', 'sha256', ref.sha256));
      expect(raw.equals(e.built.pack.objects.get(ref.sha256)!)).toBe(true);
    }
  });

  it('C8 a refusal does not print a key object either', async () => {
    const e = await mk({ lockSha: sha('other') });
    const got = await expectRefused(e, 'lock_mismatch');
    noLeak(e, got);
  });

  it('C8 the source names no key, grading, judge or credential surface', () => {
    const file = path.resolve(import.meta.dirname, '../src/benchmark/runtime-pins.ts');
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2024, true);
    const FORBIDDEN_NAME = /^(key|facts|tests|ideals|rubric|correctionLog|readGradingKey)$/;
    const FORBIDDEN_NODE = /^(node:)?(fs|fs\/promises|child_process)$/;
    const found: string[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && FORBIDDEN_NAME.test(node.text))
        found.push(`name ${node.text}`);
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (/graders|judge|grade|verify|credential/.test(spec)) found.push(`import ${spec}`);
        if (FORBIDDEN_NODE.test(spec)) found.push(`import ${spec}`);
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteralLike(node.arguments[0]!) &&
        FORBIDDEN_NODE.test((node.arguments[0] as ts.StringLiteral).text)
      )
        found.push(`dynamic import ${(node.arguments[0] as ts.StringLiteral).text}`);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    expect(found).toEqual([]);
  });
});

describe('acceptance by the existing consumer', () => {
  it('C9 the new runtime parses as pins and the capture builder accepts it', async () => {
    const e = await mk();
    const { oracle } = await expectSuccess(e);
    const out = await readPackDirectory(e.outParent, 'out');
    const runtime = JSON.parse(out.objects.get(oracle.sha)!.toString('utf8')) as unknown;
    expect(runtimePinsSchema.parse(runtime)).toEqual(oracle.runtime);
    const captured = buildCaptureRuntime(runtime, evidence, [PREP, IMAGE], extras);
    expect(() => decodeCaptureRuntime(captured)).not.toThrow();
    expect(captured.vendorSha256).toBe(oracle.vendorSha256);
    expect(captured.packages).toHaveLength(3);
    expect(captured.installPolicy.scripts).toBe(false);
  });
});

describe('pack hygiene', () => {
  const walk = async (root: string, visit: (abs: string, mode: number, dir: boolean) => void) => {
    const info = await stat(root);
    visit(root, info.mode & 0o777, info.isDirectory());
    if (!info.isDirectory()) return;
    for (const name of await readdir(root)) await walk(path.join(root, name), visit);
  };

  it('C10 writes private modes, leaves nothing beside the out and keeps the input intact', async () => {
    const e = await mk();
    const inputBefore = await treeState(e.built.dir);
    await expectSuccess(e);
    const bad: string[] = [];
    await walk(e.out, (abs, mode, dir) => {
      if (mode !== (dir ? 0o700 : 0o600)) bad.push(`${abs} ${mode.toString(8)}`);
    });
    expect(bad).toEqual([]);
    expect(await readdir(e.outParent)).toEqual(['out']);
    expect(await treeState(e.built.dir)).toEqual(inputBefore);
  });

  it('C10 accepts an empty existing out directory and replaces it', async () => {
    const e = await mk();
    await mkdir(e.out, { mode: 0o755 });
    await expectSuccess(e);
    expect((await stat(e.out)).mode & 0o777).toBe(0o700);
    expect(await readdir(e.outParent)).toEqual(['out']);
    const out = await readPackDirectory(e.outParent, 'out');
    expect(out.manifest.inputs.runtime.sha256).not.toBe(
      e.built.pack.manifest.inputs.runtime.sha256,
    );
  });
});

describe('seams and laziness', () => {
  it('C11 without a repoRoot seam the real checkout is the repository', async () => {
    const e = await mk();
    const root = path.resolve(import.meta.dirname, '../../..');
    await stat(path.join(root, 'pnpm-workspace.yaml'));
    const out = path.join(root, `bench-pins-${randomBytes(6).toString('hex')}`);
    try {
      const got = await exec(e, {
        argv: argvOf(e, { out }),
        runtimePins: {
          docker: async () => {
            e.thunks.n += 1;
            return e.fake.port;
          },
        },
      });
      const exists = await stat(out).then(
        () => true,
        () => false,
      );
      expect(exists).toBe(false);
      expect(got.lines).toEqual([refusedLine('out_inside_repo')]);
      expect(got.code).toBe(3);
      expect(e.fake.calls).toEqual([]);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  it('C11 without any runtimePins seam the real checkout is the repository too', async () => {
    const e = await mk();
    const root = path.resolve(import.meta.dirname, '../../..');
    const out = path.join(root, `bench-pins-${randomBytes(6).toString('hex')}`);
    try {
      const got = await exec(e, { argv: argvOf(e, { out }), runtimePins: null });
      expect(got.lines).toEqual([refusedLine('out_inside_repo')]);
      expect(
        await stat(out).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  it('C11 the docker port is created lazily: an early refusal still prints with a bad docker env', async () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://127.0.0.1:1');
    const e = await mk({ lockSha: sha('other') });
    const got = await exec(e, { runtimePins: { repoRoot: e.repo } });
    expect(got.lines).toEqual([refusedLine('lock_mismatch')]);
    expect(got.code).toBe(3);
    expect(got.stderr).toEqual([]);
  });

  it('C11 with a valid input and no docker seam the production port refuses as docker_unavailable', async () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://127.0.0.1:1');
    const e = await mk();
    const before = await treeState(e.outParent);
    const got = await exec(e, { runtimePins: { repoRoot: e.repo } });
    expect(got.lines).toEqual([refusedLine('docker_unavailable')]);
    expect(got.code).toBe(3);
    expect(got.stderr).toEqual([]);
    expect(await treeState(e.outParent)).toEqual(before);
    await scratchEmpty(e);
  });
});
