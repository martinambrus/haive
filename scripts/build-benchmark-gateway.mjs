#!/usr/bin/env node
// Builds the benchmark egress gateway image from the squid digest the sandbox gateway pins and
// prints its immutable id (sha256:<64 hex>). It never pulls: the pinned image must already be local.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY_SOURCE = join(ROOT, 'packages/worker/src/sandbox/egress-gateway.ts');
const CONTEXT = join(ROOT, 'docker/benchmark-gateway');
const PINNED = /DEFAULT_SQUID_IMAGE\s*=\s*'(ubuntu\/squid@sha256:[0-9a-f]{64})'/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
export const BUILD_TAG = 'haive-benchmark-gateway:build';

export function pinnedSquidImage(source) {
  const match = PINNED.exec(source);
  if (!match) throw new Error('DEFAULT_SQUID_IMAGE is not a digest pin');
  return match[1];
}

export function imageId(text) {
  const id = text.trim();
  if (!IMAGE_ID.test(id)) throw new Error('docker returned no image id');
  return id;
}

export function buildArgs(squidImage) {
  return [
    'build',
    '--pull=false',
    '--network',
    'none',
    '--build-arg',
    `SQUID_IMAGE=${squidImage}`,
    '-t',
    BUILD_TAG,
    '-f',
    join(CONTEXT, 'Dockerfile'),
    CONTEXT,
  ];
}

function docker(args, stdio) {
  const result = spawnSync('docker', args, { encoding: 'utf8', stdio });
  if (result.status !== 0) throw new Error(`docker ${args[0]} exited ${result.status}`);
  return result.stdout ?? '';
}

function main() {
  const squid = pinnedSquidImage(readFileSync(GATEWAY_SOURCE, 'utf8'));
  docker(['image', 'inspect', squid], ['ignore', 'ignore', 'inherit']);
  docker(buildArgs(squid), ['ignore', 'inherit', 'inherit']);
  const id = imageId(
    docker(['image', 'inspect', BUILD_TAG, '--format', '{{.Id}}'], ['ignore', 'pipe', 'inherit']),
  );
  process.stdout.write(`${id}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
