#!/usr/bin/env node
// Builds the pinned PHP vendor tree for protected verification OUTSIDE the repository and prints
// the hash to pin as `plan.vendor.treeSha256`. composer runs in a local image (never pulled) as
// the invoking user; the tree is `<out>/vendor`. composer writes proxy files in `vendor/bin`
// (COMPOSER_BIN_COMPAT=full) instead of symlinks, and a link left anywhere is refused, never
// removed. The hash is printed by `bench vendor-hash`, the walk the materializer compares against.
// The install is the ONE step that uses the network (bridge, for the package registry).
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_IMAGE_TAG = 'composer:2';
const IMAGE_ID = /^(sha256:)?[0-9a-f]{12,64}$/;
const OWNER_LABEL = 'haive.benchmark.owner';
const OWNER_VALUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USAGE =
  'usage: build-vendor-tree.mjs --composer-json <file> --composer-lock <file> --out <abs dir outside the repo> [--image <local image id>] [--owner <label value>] [--cache-dir <abs dir>]';
const VALUE_FLAGS = ['composer-json', 'composer-lock', 'out', 'image', 'owner', 'cache-dir'];

export class BuildRefusal extends Error {
  constructor(code, detail) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.code = code;
  }
}

export function parseArgs(argv) {
  const values = new Map();
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : '';
    const value = argv[++i];
    if (!VALUE_FLAGS.includes(name) || values.has(name) || value === undefined)
      throw new BuildRefusal('usage', USAGE);
    values.set(name, value);
  }
  for (const flag of ['composer-json', 'composer-lock', 'out'])
    if (!values.has(flag)) throw new BuildRefusal('usage', USAGE);
  if (!isAbsolute(values.get('out'))) throw new BuildRefusal('out_not_absolute');
  if (values.has('cache-dir') && !isAbsolute(values.get('cache-dir')))
    throw new BuildRefusal('cache_not_absolute');
  if (values.has('image') && !IMAGE_ID.test(values.get('image')))
    throw new BuildRefusal('image_not_an_id');
  if (values.has('owner') && !OWNER_VALUE.test(values.get('owner')))
    throw new BuildRefusal('owner_invalid');
  return {
    composerJson: resolve(values.get('composer-json')),
    composerLock: resolve(values.get('composer-lock')),
    out: values.get('out'),
    image: values.get('image') ?? null,
    owner: values.get('owner') ?? 'vendor-build',
    cacheDir: values.get('cache-dir') ?? null,
  };
}

/** The nearest existing ancestor, resolved through links, plus the rest of the path. */
function resolveThroughLinks(target) {
  let existing = resolve(target);
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync(existing), ...rest);
    } catch (err) {
      if (err?.code !== 'ENOENT' || dirname(existing) === existing) throw err;
      rest.unshift(existing.slice(dirname(existing).length + 1));
      existing = dirname(existing);
    }
  }
}

/** `out` must be neither inside the repository nor contain it, links resolved. */
export function assertOutsideRepo(out, root = ROOT) {
  const real = resolveThroughLinks(out);
  const repo = realpathSync(root);
  if (real === repo || real.startsWith(repo + sep) || repo.startsWith(real + sep))
    throw new BuildRefusal('out_inside_repo');
}

export function dockerArgs({ image, out, cidFile, owner, cacheDir, uid, gid }) {
  return [
    'run',
    '--rm',
    '--pull',
    'never',
    '--cidfile',
    cidFile,
    '--label',
    `${OWNER_LABEL}=${owner}`,
    '--user',
    `${uid}:${gid}`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--mount',
    `type=bind,src=${out},dst=/app`,
    ...(cacheDir ? ['--mount', `type=bind,src=${cacheDir},dst=/cache`] : []),
    '--workdir',
    '/app',
    '--env',
    'COMPOSER_HOME=/tmp/composer-home',
    '--env',
    `COMPOSER_CACHE_DIR=${cacheDir ? '/cache' : '/tmp/composer-cache'}`,
    '--env',
    'COMPOSER_BIN_COMPAT=full',
    image,
    'install',
    '--no-scripts',
    '--no-plugins',
    '--no-interaction',
    '--prefer-dist',
  ];
}

/** Every entry under `dir` that is not a regular file or a directory, as relative paths. */
export function findLinks(dir, rel = '') {
  const found = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    const kind = lstatSync(join(dir, path));
    if (kind.isDirectory()) found.push(...findLinks(dir, path));
    else if (!kind.isFile()) found.push(path);
  }
  return found.sort();
}

function run(docker, args, stdio) {
  const result = docker(args, stdio);
  if (result.status !== 0)
    throw new BuildRefusal('docker_failed', `${args[0]} exited ${result.status}`);
  return result.stdout ?? '';
}

const spawnDocker = (args, stdio) => spawnSync('docker', args, { encoding: 'utf8', stdio });
const spawnHash = (dir) =>
  spawnSync('pnpm', ['--silent', 'bench', 'vendor-hash', '--dir', dir], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });

export function build(args, ports = {}) {
  const docker = ports.docker ?? spawnDocker;
  const hash = ports.hash ?? spawnHash;
  const log = ports.log ?? ((line) => process.stderr.write(`${line}\n`));
  const root = ports.root ?? ROOT;
  assertOutsideRepo(args.out, root);
  const out = resolveThroughLinks(args.out);
  try {
    if (readdirSync(out).length) throw new BuildRefusal('out_not_empty');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  // The private cidfile directory must sit outside every mount the installer can write.
  const cidBase = realpathSync(ports.tmp ?? tmpdir());
  for (const mount of [out, args.cacheDir].filter(Boolean)) {
    const real = resolveThroughLinks(mount);
    if (cidBase === real || cidBase.startsWith(real + sep))
      throw new BuildRefusal('cid_inside_mount');
  }
  const image =
    args.image ??
    run(
      docker,
      ['image', 'inspect', DEFAULT_IMAGE_TAG, '--format', '{{.Id}}'],
      ['ignore', 'pipe', 'inherit'],
    ).trim();
  if (!IMAGE_ID.test(image)) throw new BuildRefusal('image_not_an_id');
  mkdirSync(out, { recursive: true, mode: 0o755 });
  copyFileSync(args.composerJson, join(out, 'composer.json'));
  copyFileSync(args.composerLock, join(out, 'composer.lock'));
  // The cidfile names what cleanup removes, so it lives in a private host directory (0700), never in a
  // mount the installer can write: a compromised installer could otherwise point cleanup at another container.
  const cidDir = mkdtempSync(join(cidBase, 'vendor-build-cid-'));
  const cidFile = join(cidDir, 'cid');
  try {
    run(
      docker,
      dockerArgs({
        image,
        out,
        cidFile,
        owner: args.owner,
        cacheDir: args.cacheDir,
        uid: process.getuid(),
        gid: process.getgid(),
      }),
      ['ignore', 'inherit', 'inherit'],
    );
  } finally {
    // --rm normally removed it; if the container is still there, remove it by the exact id it wrote
    let id = '';
    try {
      id = readFileSync(cidFile, 'utf8').trim();
    } catch {
      // no cidfile: nothing was created
    }
    if (id) docker(['rm', '--force', id], ['ignore', 'ignore', 'ignore']);
    rmSync(cidDir, { recursive: true, force: true });
  }
  const vendor = join(out, 'vendor');
  const links = findLinks(vendor);
  if (links.length)
    throw new BuildRefusal('links_in_vendor', `${links.length}: ${links.slice(0, 10).join(', ')}`);
  const printed = hash(vendor);
  const line = (printed.stdout ?? '').trim().split('\n').pop();
  const result = printed.status === 0 ? JSON.parse(line) : {};
  if (typeof result.treeSha256 !== 'string') throw new BuildRefusal('hash_refused', line);
  log(`vendor tree: ${vendor}`);
  return { vendor, ...result };
}

function main() {
  try {
    const result = build(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    if (!(err instanceof BuildRefusal)) throw err;
    process.stderr.write(`refused: ${err.message}\n`);
    process.exitCode = err.code === 'usage' ? 2 : 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
