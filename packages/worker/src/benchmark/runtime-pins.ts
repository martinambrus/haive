import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lstatNoFollow,
  openDirNoFollow,
  readdirNoFollow,
  readFileNoFollow,
  type FileIdentity,
} from '@haive/shared/fs-safe';
import type { ObjectRef, Pack } from '@haive/module-benchmarks/contracts';
import {
  parseStrictJson,
  sealManifest,
  sha256,
  validatePack,
} from '@haive/module-benchmarks/pack-codec';
import { checkedDirIdentity, removeCheckedEmptyDir } from './authoring-shared.js';
import { getObject, putObject } from './manifest-inputs.js';
import type { MutationLimits } from './mutation.js';
import { runtimePinsSchema } from './payloads.js';
import { snapshotVendor, VENDOR_LIMITS } from './protected-materialize.js';
import { publishPack } from './publish-pack.js';
import type { DockerPort } from './resource-owner.js';
import { withScratch } from './scratch.js';

export const RUNTIME_PINS_REFUSAL_CODES = [
  'out_inside_repo',
  'out_not_empty',
  'out_unusable',
  'out_publish_failed',
  'runtime_unreadable',
  'already_captured',
  'lock_unreadable',
  'lock_mismatch',
  'packages_mismatch',
  'vendor_lock_mismatch',
  'image_absent',
  'php_mismatch',
  'docker_unavailable',
  'docker_failed',
] as const;
export type RuntimePinsRefusalCode = (typeof RUNTIME_PINS_REFUSAL_CODES)[number];

export class RuntimePinsRefusal extends Error {
  constructor(readonly code: RuntimePinsRefusalCode) {
    super(`Runtime pins refused: ${code}`);
    this.name = 'RuntimePinsRefusal';
  }
}

export interface RuntimePinsInput {
  pack: Pack;
  vendorDir: string;
  composerImage: string;
  out: string;
  inputDirs: readonly string[];
  repoRoot?: string;
  scratchRoot: string;
  docker?: () => Promise<DockerPort>;
  vendorLimits?: Partial<MutationLimits>;
}

export interface RuntimePinsReport {
  packId: string;
  inputHash: string;
  previousInputHash: string;
  runtimeSha256: string;
  vendorSha256: string;
  previousVendorSha256: string | null;
  php: string;
  packages: number;
}

const CHECKOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const LEAF_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const PHP_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+~_-]*$/;
const COMPOSER_LINE = /^([0-9a-f]{64}) {2}\S.*$/;

const isPlain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const member = (from: Record<string, unknown>, name: string): unknown =>
  Object.hasOwn(from, name) ? from[name] : undefined;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

async function checkOut(out: string, repoRoot: string, inputDirs: readonly string[]) {
  const abs = path.resolve(out);
  const root = path.resolve(repoRoot);
  if (abs === root || abs.startsWith(root + path.sep) || root.startsWith(abs + path.sep))
    throw new RuntimePinsRefusal('out_inside_repo');
  const inside = (dir: string) => {
    const base = path.resolve(dir);
    return abs === base || abs.startsWith(base + path.sep);
  };
  if (inputDirs.some(inside)) throw new RuntimePinsRefusal('out_unusable');
  const parent = path.dirname(abs);
  const name = path.basename(abs);
  try {
    const held = await openDirNoFollow('/', parent.slice(1));
    await held.close();
    const inputs = await Promise.all(
      inputDirs.map((dir) => lstatNoFollow(path.resolve(dir), '', { bigint: true })),
    );
    let ancestor = abs;
    for (;;) {
      const info = await lstatNoFollow('/', ancestor.slice(1), { bigint: true, strict: true });
      if (
        info?.kind === 'directory' &&
        inputs.some(
          (input) =>
            input?.kind === 'directory' &&
            input.stats.dev === info.stats.dev &&
            input.stats.ino === info.stats.ino,
        )
      )
        throw new RuntimePinsRefusal('out_unusable');
      const next = path.dirname(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
  } catch {
    throw new RuntimePinsRefusal('out_unusable');
  }
  if (!LEAF_NAME.test(name)) throw new RuntimePinsRefusal('out_unusable');
  let leaf;
  try {
    leaf = await lstatNoFollow(parent, name, { bigint: true });
  } catch {
    throw new RuntimePinsRefusal('out_unusable');
  }
  let emptyDir: FileIdentity | null = null;
  if (leaf !== null) {
    if (leaf.kind !== 'directory') throw new RuntimePinsRefusal('out_not_empty');
    let entries;
    try {
      entries = await readdirNoFollow(parent, name);
    } catch {
      throw new RuntimePinsRefusal('out_not_empty');
    }
    if (entries === null || entries.length > 0) throw new RuntimePinsRefusal('out_not_empty');
    emptyDir = checkedDirIdentity(leaf);
  }
  return { parent, name, emptyDir };
}

interface OldPin {
  version: string;
  contentSha256: string;
}
function readOldRuntime(pack: Pack) {
  let old: unknown;
  try {
    old = getObject(pack.objects, pack.manifest.inputs.runtime);
  } catch {
    throw new RuntimePinsRefusal('runtime_unreadable');
  }
  if (!isPlain(old)) throw new RuntimePinsRefusal('runtime_unreadable');
  const image = member(old, 'image');
  const lockHash = member(old, 'composerLockSha256');
  const listed = member(old, 'packages');
  const vendor = member(old, 'vendorSha256');
  if (
    typeof image !== 'string' ||
    !IMAGE_ID.test(image) ||
    typeof lockHash !== 'string' ||
    !HEX64.test(lockHash) ||
    !Array.isArray(listed)
  )
    throw new RuntimePinsRefusal('runtime_unreadable');
  const pins = new Map<string, OldPin>();
  for (const entry of listed) {
    if (!isPlain(entry)) throw new RuntimePinsRefusal('runtime_unreadable');
    const name = member(entry, 'package');
    const version = member(entry, 'version');
    const contentSha256 = member(entry, 'contentSha256');
    if (
      typeof name !== 'string' ||
      typeof version !== 'string' ||
      typeof contentSha256 !== 'string' ||
      !HEX64.test(contentSha256) ||
      pins.has(name)
    )
      throw new RuntimePinsRefusal('runtime_unreadable');
    pins.set(name, { version, contentSha256 });
  }
  if (Object.hasOwn(old, 'capture')) throw new RuntimePinsRefusal('already_captured');
  return {
    old,
    image,
    lockHash,
    pins,
    previousVendorSha256: typeof vendor === 'string' && HEX64.test(vendor) ? vendor : null,
  };
}

function readLock(pack: Pack) {
  const entry = pack.manifest.inputs.files.find((file) => file.path === 'composer.lock');
  const bytes = entry ? pack.objects.get(entry.sha256) : undefined;
  if (!entry || !bytes || bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256)
    throw new RuntimePinsRefusal('lock_unreadable');
  let lock: unknown;
  try {
    lock = parseStrictJson(bytes);
  } catch {
    throw new RuntimePinsRefusal('lock_unreadable');
  }
  if (!isPlain(lock)) throw new RuntimePinsRefusal('lock_unreadable');
  const main = member(lock, 'packages');
  const dev = member(lock, 'packages-dev');
  if (!Array.isArray(main) || !(dev === undefined || dev === null || Array.isArray(dev)))
    throw new RuntimePinsRefusal('lock_unreadable');
  const all: unknown[] = [...main, ...(dev ?? [])];
  const seen = new Set<string>();
  const entries: Record<string, unknown>[] = [];
  for (const item of all) {
    if (!isPlain(item)) throw new RuntimePinsRefusal('lock_unreadable');
    const name = member(item, 'name');
    if (!text(name) || !text(member(item, 'version')) || seen.has(name))
      throw new RuntimePinsRefusal('lock_unreadable');
    seen.add(name);
    entries.push(item);
  }
  return { entries, hash: entry.sha256 };
}

const referenceOf = (entry: Record<string, unknown>, section: string): string | null => {
  const part = member(entry, section);
  const ref = isPlain(part) ? member(part, 'reference') : undefined;
  return typeof ref === 'string' ? ref : null;
};

function derivePackages(entries: Record<string, unknown>[], pins: Map<string, OldPin>) {
  const rows = entries.map((entry) => {
    const name = member(entry, 'name') as string;
    const version = member(entry, 'version') as string;
    const pin = pins.get(name);
    if (!pin || pin.version !== version) throw new RuntimePinsRefusal('packages_mismatch');
    return {
      package: name,
      version,
      distReference: referenceOf(entry, 'dist'),
      sourceReference: referenceOf(entry, 'source'),
      contentSha256: pin.contentSha256,
    };
  });
  if (rows.length !== pins.size) throw new RuntimePinsRefusal('packages_mismatch');
  return rows.sort((a, b) => (a.package < b.package ? -1 : a.package > b.package ? 1 : 0));
}

const INSTALLED_JSON = 'composer/installed.json';

async function checkInstalled(vendorDir: string, entries: Record<string, unknown>[]) {
  try {
    const read = await readFileNoFollow(vendorDir, INSTALLED_JSON, {
      strict: true,
      maxBytes: VENDOR_LIMITS.fileBytes,
    });
    if (!read || read.truncated || read.data.length !== read.size) throw new Error();
    const installed = parseStrictJson(read.data, {
      jsonBytes: VENDOR_LIMITS.fileBytes,
      entries: VENDOR_LIMITS.entries,
      depth: VENDOR_LIMITS.depth,
    });
    const listed = Array.isArray(installed)
      ? installed
      : isPlain(installed)
        ? member(installed, 'packages')
        : undefined;
    if (!Array.isArray(listed)) throw new Error();
    const expected = new Map(
      entries.map((entry) => [member(entry, 'name'), member(entry, 'version')]),
    );
    const seen = new Set<string>();
    for (const entry of listed) {
      if (!isPlain(entry)) throw new Error();
      const name = member(entry, 'name');
      const version = member(entry, 'version');
      if (!text(name) || !text(version) || seen.has(name) || expected.get(name) !== version)
        throw new Error();
      seen.add(name);
    }
    if (seen.size !== expected.size) throw new Error();
    return sha256(read.data);
  } catch {
    throw new RuntimePinsRefusal('vendor_lock_mismatch');
  }
}

async function measure(docker: DockerPort, scratch: string, image: string, args: string[]) {
  const name = `cid-${randomBytes(8).toString('hex')}`;
  const [entrypoint, ...rest] = args;
  const argv = [
    'run',
    '--rm',
    '--pull',
    'never',
    '--cidfile',
    path.join(scratch, name),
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
    entrypoint!,
    image,
    ...rest,
  ];
  try {
    let result;
    try {
      result = await docker(argv, { timeoutMs: 60_000 });
    } catch {
      throw new RuntimePinsRefusal('docker_failed');
    }
    if (result.exitCode !== 0 || result.timedOut || result.outputLimited)
      throw new RuntimePinsRefusal('docker_failed');
    return result.stdout.trim();
  } finally {
    let id: string | null = null;
    try {
      const read = await readFileNoFollow(scratch, name, { maxBytes: 256 });
      id = read === null ? null : read.data.toString('utf8');
    } catch {
      id = null;
    }
    if (id !== null && HEX64.test(id))
      await docker(['rm', '--force', id], { timeoutMs: 30_000 }).catch(() => undefined);
  }
}

const claimHolds = (claim: unknown, measured: string): boolean =>
  typeof claim === 'string' &&
  measured.startsWith(claim) &&
  (measured.length === claim.length || measured[claim.length] === '.');

const defaultDocker = async (): Promise<DockerPort> =>
  (await import('./docker-context.js')).productionDockerPort();

async function refuseMissingImage(docker: DockerPort): Promise<never> {
  try {
    const daemon = await docker(['version', '--format', '{{.Server.Version}}'], {
      timeoutMs: 30_000,
    });
    if (daemon.exitCode !== 0 || daemon.timedOut || daemon.outputLimited) throw new Error();
  } catch {
    throw new RuntimePinsRefusal('docker_unavailable');
  }
  throw new RuntimePinsRefusal('image_absent');
}

export async function writeRuntimePins(input: RuntimePinsInput): Promise<RuntimePinsReport> {
  const { pack } = input;
  const target = await checkOut(input.out, input.repoRoot ?? CHECKOUT_ROOT, input.inputDirs);

  const { old, image, lockHash, pins, previousVendorSha256 } = readOldRuntime(pack);
  const lock = readLock(pack);
  if (lock.hash !== lockHash) throw new RuntimePinsRefusal('lock_mismatch');
  const packages = derivePackages(lock.entries, pins);

  const installedHash = await checkInstalled(input.vendorDir, lock.entries);
  const tree = await snapshotVendor(input.vendorDir, input.vendorLimits);
  if (tree.files.find((file) => file.path === INSTALLED_JSON)?.sha256 !== installedHash)
    throw new RuntimePinsRefusal('vendor_lock_mismatch');

  let php = '';
  let composerPharSha256 = '';
  await withScratch(input.scratchRoot, async (scratch) => {
    let docker: DockerPort;
    try {
      docker = await (input.docker ?? defaultDocker)();
    } catch {
      throw new RuntimePinsRefusal('docker_unavailable');
    }
    for (const id of new Set([image, input.composerImage])) {
      let seen;
      try {
        seen = await docker(['image', 'inspect', '--format', '{{.Id}}', id], {
          timeoutMs: 30_000,
        });
      } catch {
        return refuseMissingImage(docker);
      }
      if (seen.exitCode !== 0 || seen.timedOut || seen.outputLimited || seen.stdout.trim() !== id)
        return refuseMissingImage(docker);
    }
    const measured = await measure(docker, scratch, image, ['php', '-r', 'echo PHP_VERSION;']);
    if (!PHP_VERSION.test(measured)) throw new RuntimePinsRefusal('docker_failed');
    for (const claim of ['php', 'phpVersion'])
      if (Object.hasOwn(old, claim) && !claimHolds(old[claim], measured))
        throw new RuntimePinsRefusal('php_mismatch');
    php = measured;
    const line = await measure(docker, scratch, input.composerImage, [
      'sh',
      '-c',
      'p=$(command -v composer) && sha256sum "$p"',
    ]);
    const parsed = COMPOSER_LINE.exec(line);
    if (!parsed || line.includes('\n')) throw new RuntimePinsRefusal('docker_failed');
    composerPharSha256 = parsed[1]!;
  });

  const runtime = {
    image,
    php,
    composerLockSha256: lockHash,
    composerPharSha256,
    vendorSha256: tree.hash,
    vendorBytesTracked: false,
    installPolicy: { networkDuringSamples: false, plugins: false, scripts: false },
    packages,
  };
  if (!runtimePinsSchema.safeParse(runtime).success)
    throw new RuntimePinsRefusal('runtime_unreadable');

  const all = new Map(pack.objects);
  const ref = putObject(all, runtime);
  let next: Pack;
  try {
    const manifest = sealManifest({
      ...pack.manifest,
      inputs: { ...pack.manifest.inputs, runtime: ref },
    });
    const hashes = new Set<string>();
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      if ('sha256' in value && 'bytes' in value) {
        hashes.add((value as ObjectRef).sha256);
        return;
      }
      Object.values(value).forEach(visit);
    };
    visit(manifest);
    next = {
      manifest,
      objects: new Map([...all].filter(([hash]) => hashes.has(hash))),
    };
    validatePack(next);
  } catch {
    throw new RuntimePinsRefusal('out_publish_failed');
  }

  try {
    if (target.emptyDir) await removeCheckedEmptyDir(target.parent, target.name, target.emptyDir);
    await publishPack(next, { parent: target.parent, name: target.name }, { private: true });
  } catch {
    throw new RuntimePinsRefusal('out_publish_failed');
  }

  return {
    packId: next.manifest.packId,
    inputHash: next.manifest.inputHash,
    previousInputHash: pack.manifest.inputHash,
    runtimeSha256: ref.sha256,
    vendorSha256: tree.hash,
    previousVendorSha256,
    php,
    packages: packages.length,
  };
}
