import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pack } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sealManifest } from '@haive/module-benchmarks/pack-codec';
import { publishPack } from '../../src/benchmark/publish-pack.js';
import type { DockerPort } from '../../src/benchmark/resource-owner.js';
import { fixture } from './benchmark-fixture.js';
import { tempDir } from './benchmark-bench-support.js';

export const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const IMAGE = `sha256:${sha('runtime-image')}`;
export const COMPOSER_IMAGE = `sha256:${sha('composer-image')}`;
export const OLD_VENDOR = sha('old-vendor-tree');
export const KEY_MEMBERS = ['facts', 'tests', 'ideals', 'rubric', 'correctionLog'] as const;

const ref40 = (label: string) => sha(label).slice(0, 40);
/** Two `packages` and one `packages-dev`; one null dist reference, one package with no source member. */
export function lockDocument(): Record<string, unknown> {
  return {
    _readme: ['synthetic lock'],
    'content-hash': sha('content-hash').slice(0, 32),
    packages: [
      {
        name: 'acme/zeta',
        version: '1.2.0',
        dist: { type: 'zip', url: 'https://example.invalid/zeta.zip', reference: ref40('zd') },
        source: { type: 'git', url: 'https://example.invalid/zeta.git', reference: ref40('zs') },
      },
      {
        name: 'acme-tools/core',
        version: 'v2.0.1',
        dist: { type: 'zip', url: 'https://example.invalid/core.zip', reference: null },
        source: { type: 'git', url: 'https://example.invalid/core.git', reference: ref40('cs') },
      },
    ],
    'packages-dev': [
      {
        name: 'Acme/dev',
        version: '3.0.0',
        dist: { type: 'zip', url: 'https://example.invalid/dev.zip', reference: ref40('dd') },
      },
    ],
  };
}
export interface LockEntry {
  name: string;
  version: string;
  dist?: { reference?: unknown };
  source?: { reference?: unknown };
}
const lockEntries = (doc: Record<string, unknown>): LockEntry[] => [
  ...(doc.packages as LockEntry[]),
  ...((doc['packages-dev'] as LockEntry[] | undefined) ?? []),
];

export type LockVariant =
  | 'ok'
  | 'absent'
  | 'nested-only'
  | 'invalid-json'
  | 'duplicate-names'
  | 'no-packages'
  | 'empty-name';

export interface PinsOptions {
  lockDocument?: Record<string, unknown>;
  /** Present in the options with `undefined` means: omit the member. Default `'8.3'`. */
  phpVersion?: unknown;
  /** Default: omitted. */
  php?: unknown;
  image?: unknown;
  lockSha?: unknown;
  oldVendorSha?: unknown;
  lock?: LockVariant;
  oldPackages?: (defaults: Record<string, unknown>[]) => unknown;
  extra?: Record<string, unknown>;
  drop?: string[];
  rawRuntime?: unknown;
}

export interface BuiltPins {
  parent: string;
  name: string;
  dir: string;
  pack: Pack;
  lockDoc: Record<string, unknown>;
  lockBytes: Buffer | null;
  oldRuntime: unknown;
  oldRuntimeSha: string;
  image: string;
  oldPackages: Record<string, unknown>[];
  markers: string[];
  packageNames: string[];
}

const jsonBytes = (value: unknown) => Buffer.from(canonicalJson(value));
const pretty = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 4)}\n`);

/** A sealed, valid pack whose runtime object has the OLD pin shape; all five key objects are unparseable text. */
export async function buildPinsPack(opts: PinsOptions = {}): Promise<BuiltPins> {
  const base = fixture();
  const dataRef = base.manifest.inputs.tasks[0]!;
  // The base fixture's task data and its unit's lexical snapshot object stay referenced.
  const keep = [dataRef, base.manifest.inputs.fixtures[0]!.retrievalSnapshot!];
  const objects = new Map<string, Buffer>(
    keep.map((ref) => [ref.sha256, base.objects.get(ref.sha256)!]),
  );
  const add = (bytes: Buffer) => {
    objects.set(sha(bytes), bytes);
    return { sha256: sha(bytes), bytes: bytes.length };
  };

  const variant = opts.lock ?? 'ok';
  const lockDoc = opts.lockDocument ?? lockDocument();
  let lockBytes: Buffer | null = pretty(lockDoc);
  if (variant === 'invalid-json') lockBytes = Buffer.from('{"packages": [ not json');
  if (variant === 'no-packages') lockBytes = pretty({ 'packages-dev': [] });
  if (variant === 'duplicate-names') {
    const doc = lockDocument();
    (doc['packages-dev'] as LockEntry[]).push({ name: 'acme/zeta', version: '1.2.0' });
    lockBytes = pretty(doc);
  }
  if (variant === 'empty-name') {
    const doc = lockDocument();
    (doc.packages as LockEntry[])[0]!.name = '';
    lockBytes = pretty(doc);
  }
  if (variant === 'absent') lockBytes = null;
  const files: Record<string, unknown>[] = [
    {
      ...add(Buffer.from('{"name":"synthetic/app","require":{}}\n')),
      path: 'composer.json',
      mode: '100644',
    },
  ];
  if (lockBytes)
    files.push({
      ...add(lockBytes),
      path: variant === 'nested-only' ? 'sub/composer.lock' : 'composer.lock',
      mode: '100644',
    });

  const entries = lockEntries(lockDoc);
  const defaults = entries.map((e) => ({
    package: e.name,
    version: e.version,
    contentSha256: sha(`content-${e.name}`),
  }));
  const image = (Object.hasOwn(opts, 'image') ? opts.image : IMAGE) as string;
  const runtime: Record<string, unknown> = {
    image,
    composerLockSha256: Object.hasOwn(opts, 'lockSha')
      ? opts.lockSha
      : sha(lockBytes ?? Buffer.from('absent')),
    dependencyPolicy: { allowScripts: false, allowPlugins: false, network: 'none' },
    vendorSha256: Object.hasOwn(opts, 'oldVendorSha') ? opts.oldVendorSha : OLD_VENDOR,
    packages: opts.oldPackages ? opts.oldPackages(defaults) : defaults,
  };
  const phpVersion = Object.hasOwn(opts, 'phpVersion') ? opts.phpVersion : '8.3';
  if (phpVersion !== undefined) runtime.phpVersion = phpVersion;
  if (Object.hasOwn(opts, 'php') && opts.php !== undefined) runtime.php = opts.php;
  Object.assign(runtime, opts.extra);
  for (const name of opts.drop ?? []) delete runtime[name];
  const oldRuntime = Object.hasOwn(opts, 'rawRuntime') ? opts.rawRuntime : runtime;
  const runtimeBytes = jsonBytes(oldRuntime);
  const runtimeRef = add(runtimeBytes);

  const markers: string[] = [];
  const key = Object.fromEntries(
    KEY_MEMBERS.map((member) => {
      const marker = `KEYMARKER-${randomBytes(12).toString('hex')}`;
      markers.push(marker);
      return [member, add(Buffer.from(`${marker} ${member} <<not json: {[\n`))];
    }),
  );

  const manifest = sealManifest({
    ...base.manifest,
    inputs: { ...base.manifest.inputs, files, runtime: runtimeRef },
    key,
  });
  const pack: Pack = { manifest, objects };
  const parent = tempDir('bench-pins-in-');
  await publishPack(pack, { parent, name: 'pack' }, { private: true });
  const oldPackages = defaults;
  return {
    parent,
    name: 'pack',
    dir: path.join(parent, 'pack'),
    pack,
    lockDoc,
    lockBytes,
    oldRuntime,
    oldRuntimeSha: runtimeRef.sha256,
    image,
    oldPackages,
    markers,
    packageNames: entries.map((e) => e.name),
  };
}

export interface Measured {
  php: string;
  composerPhar: string;
  vendorSha256: string;
}
/** The expected new runtime object, computed from the fixture's inputs and the measured facts only. */
export function expectedRuntime(built: BuiltPins, measured: Measured) {
  const old = built.oldRuntime as { packages: { package: string; version: string }[] } & Record<
    string,
    unknown
  >;
  const contentOf = (name: string, version: string) =>
    (old.packages as { package: string; version: string; contentSha256: string }[]).find(
      (p) => p.package === name && p.version === version,
    )!.contentSha256;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const packages = lockEntries(built.lockDoc)
    .map((e) => ({
      package: e.name,
      version: e.version,
      distReference: str(e.dist?.reference),
      sourceReference: str(e.source?.reference),
      contentSha256: contentOf(e.name, e.version),
    }))
    .sort((a, b) => (a.package < b.package ? -1 : a.package > b.package ? 1 : 0));
  return {
    image: built.image,
    php: measured.php,
    composerLockSha256: old.composerLockSha256 as string,
    composerPharSha256: measured.composerPhar,
    vendorSha256: measured.vendorSha256,
    vendorBytesTracked: false as const,
    installPolicy: { networkDuringSamples: false, plugins: false, scripts: false } as const,
    packages,
  };
}

/** Builds the synthetic vendor tree in `dir` (a fresh registered temp directory by default). */
export async function vendorDir(dir = tempDir('bench-pins-vendor-')): Promise<string> {
  await mkdir(path.join(dir, 'composer'), { recursive: true });
  await mkdir(path.join(dir, 'bin'), { recursive: true });
  await writeFile(path.join(dir, 'autoload.php'), '<?php // autoload\n');
  await writeFile(path.join(dir, 'composer/real.php'), '<?php // real\n');
  await writeFile(
    path.join(dir, 'composer/installed.json'),
    JSON.stringify({
      packages: lockEntries(lockDocument()),
      dev: true,
      'dev-package-names': ['Acme/dev'],
    }),
  );
  await writeFile(path.join(dir, 'bin/phpunit'), '<?php // proxy\n', { mode: 0o755 });
  return dir;
}
export async function linkedVendorDir(): Promise<string> {
  const dir = await vendorDir();
  await symlink('/etc/hostname', path.join(dir, 'bin/link'));
  return dir;
}

export interface RunKnobs {
  exitCode?: number | null;
  timedOut?: boolean;
  outputLimited?: boolean;
  stdout?: string;
  /** `'omit'`: the container id file is never written; any other string is its exact content. */
  cid?: 'omit' | string;
}
export interface FakeDockerConfig {
  present?: readonly string[];
  inspect?: Record<string, { exitCode?: number | null; timedOut?: boolean; stdout?: string }>;
  phpVersion?: string;
  composerHash?: string;
  php?: RunKnobs;
  composer?: RunKnobs;
  rm?: { exitCode?: number | null; throws?: boolean };
  /** Runs before each fake `docker run` answers: the window between the `--out` check and the publish. */
  onRun?: () => Promise<void>;
}
export interface FakeCall {
  args: string[];
  opts: Parameters<DockerPort>[1];
  cid?: string;
  cidfile?: string;
  cidExisted?: boolean;
  cidDirMode?: number;
}
export interface FakeDocker {
  port: DockerPort;
  calls: FakeCall[];
  cids: string[];
  runs: FakeCall[];
}
export const COMPOSER_HASH = sha('composer-phar');

export function fakeDocker(config: FakeDockerConfig = {}): FakeDocker {
  const present = new Set(config.present ?? [IMAGE, COMPOSER_IMAGE]);
  const calls: FakeCall[] = [];
  const cids: string[] = [];
  const port: DockerPort = async (args, opts) => {
    const call: FakeCall = { args: [...args], opts: opts ? { ...opts } : opts };
    calls.push(call);
    if (args[0] === 'version')
      return { exitCode: 0, stdout: '26.0.0\n', stderr: '', timedOut: false };
    if (args[0] === 'image' && args[1] === 'inspect') {
      const id = args[args.length - 1]!;
      const knob = config.inspect?.[id] ?? {};
      const ok = present.has(id);
      return {
        exitCode: knob.exitCode !== undefined ? knob.exitCode : ok ? 0 : 1,
        stdout: knob.stdout ?? (ok ? `${id}\n` : ''),
        stderr: '',
        timedOut: knob.timedOut ?? false,
      };
    }
    if (args[0] === 'rm') {
      if (config.rm?.throws) throw new Error('fake docker: rm failed');
      const exitCode = config.rm?.exitCode !== undefined ? config.rm.exitCode : 0;
      return { exitCode, stdout: '', stderr: '', timedOut: false };
    }
    if (args[0] !== 'run') throw new Error(`fake docker: unexpected call ${args.join(' ')}`);
    await config.onRun?.();
    const entry = args[args.indexOf('--entrypoint') + 1];
    const knobs = (entry === 'php' ? config.php : config.composer) ?? {};
    const at = args.indexOf('--cidfile');
    if (at >= 0 && knobs.cid !== 'omit') {
      const file = args[at + 1]!;
      call.cidfile = file;
      call.cidExisted = await lstat(file).then(
        () => true,
        () => false,
      );
      call.cidDirMode = (await stat(path.dirname(file))).mode & 0o777;
      const id = knobs.cid ?? randomBytes(32).toString('hex');
      call.cid = id;
      cids.push(id);
      await writeFile(file, id, { flag: 'wx' });
    }
    const stdout =
      knobs.stdout ??
      (entry === 'php'
        ? (config.phpVersion ?? '8.3.36')
        : `${config.composerHash ?? COMPOSER_HASH}  /usr/bin/composer\n`);
    return {
      exitCode: knobs.exitCode !== undefined ? knobs.exitCode : 0,
      stdout,
      stderr: '',
      timedOut: knobs.timedOut ?? false,
      ...(knobs.outputLimited ? { outputLimited: true } : {}),
    };
  };
  return {
    port,
    calls,
    cids,
    get runs() {
      return calls.filter((c) => c.args[0] === 'run');
    },
  };
}

/** Every path under a directory with type, mode and content hash; null when it does not exist. */
export async function treeState(root: string): Promise<string[] | null> {
  const info = await lstat(root).catch(() => null);
  if (!info) return null;
  const rows: string[] = [];
  const walk = async (abs: string, rel: string): Promise<void> => {
    const st = await lstat(abs);
    const mode = (st.mode & 0o7777).toString(8);
    if (st.isSymbolicLink()) rows.push(`${rel} link ${mode}`);
    else if (st.isDirectory()) {
      rows.push(`${rel} dir ${mode}`);
      for (const name of (await readdir(abs)).sort())
        await walk(path.join(abs, name), `${rel}/${name}`);
    } else rows.push(`${rel} file ${mode} ${sha(await readFile(abs))}`);
  };
  await walk(root, '.');
  return rows;
}
