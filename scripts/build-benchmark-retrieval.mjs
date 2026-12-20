#!/usr/bin/env node
// Bundles the benchmark retrieval entry on the host and builds its image from the node base named
// by BENCHMARK_RETRIEVAL_BASE_IMAGE, printing the immutable id (sha256:<64 hex>). It never pulls.
// An id-derived tag retains each image when a later build advances the temporary build tag.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONTEXT = join(ROOT, 'docker/benchmark-retrieval');
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const BASE_IMAGE = /^([^\s@]+@)?sha256:[0-9a-f]{64}$/;
const BUNDLE = 'retrieval.mjs';
export const BUILD_TAG = 'haive-benchmark-retrieval:build';
export const ENTRY = 'packages/worker/src/benchmark/retrieval-main.ts';

export function baseImageRef(env) {
  const ref = env.BENCHMARK_RETRIEVAL_BASE_IMAGE ?? '';
  if (!BASE_IMAGE.test(ref)) throw new Error('BENCHMARK_RETRIEVAL_BASE_IMAGE is not a digest pin');
  return ref;
}

export function imageId(text) {
  const id = text.trim();
  if (!IMAGE_ID.test(id)) throw new Error('docker returned no image id');
  return id;
}

export function buildArgs(base, context) {
  return [
    'build',
    '--pull=false',
    '--network',
    'none',
    '--build-arg',
    `NODE_IMAGE=${base}`,
    '-t',
    BUILD_TAG,
    '-f',
    join(CONTEXT, 'Dockerfile'),
    context,
  ];
}

export async function bundleRetrieval({ root, outDir }) {
  const { build } = await import('vite');
  await build({
    root,
    configFile: false,
    logLevel: 'warn',
    ssr: { noExternal: true, target: 'node' },
    build: {
      ssr: join(root, ENTRY),
      outDir,
      emptyOutDir: true,
      minify: false,
      target: 'node26',
      sourcemap: false,
      rollupOptions: {
        output: { format: 'es', entryFileNames: BUNDLE, codeSplitting: false },
      },
    },
  });
  const bundle = join(outDir, BUNDLE);
  if (!existsSync(bundle)) throw new Error('the retrieval bundle was not written');
  return bundle;
}

function docker(args, stdio) {
  const result = spawnSync('docker', args, { encoding: 'utf8', stdio });
  if (result.status !== 0) throw new Error(`docker ${args[0]} exited ${result.status}`);
  return result.stdout ?? '';
}

async function main() {
  const base = baseImageRef(process.env);
  const dir = mkdtempSync(join(tmpdir(), 'haive-retrieval-'));
  try {
    await bundleRetrieval({ root: ROOT, outDir: dir });
    docker(['image', 'inspect', base], ['ignore', 'ignore', 'inherit']);
    docker(buildArgs(base, dir), ['ignore', 'inherit', 'inherit']);
    const id = imageId(
      docker(['image', 'inspect', BUILD_TAG, '--format', '{{.Id}}'], ['ignore', 'pipe', 'inherit']),
    );
    docker(
      ['image', 'tag', id, `haive-benchmark-retrieval:${id.slice(7)}`],
      ['ignore', 'ignore', 'inherit'],
    );
    process.stdout.write(`${id}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
