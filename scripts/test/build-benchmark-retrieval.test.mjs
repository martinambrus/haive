import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BUILD_TAG,
  ENTRY,
  baseImageRef,
  buildArgs,
  imageId,
} from '../build-benchmark-retrieval.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dockerfile = readFileSync(join(root, 'docker/benchmark-retrieval/Dockerfile'), 'utf8');
const hex = 'b'.repeat(64);
const instructions = dockerfile
  .split('\n')
  .filter((l) => /^[A-Z]+\b/.test(l))
  .map((l) => l.split(/\s/)[0]);

describe('build-benchmark-retrieval', () => {
  it('names an entry that exists', () => {
    assert.ok(existsSync(join(root, ENTRY)));
    assert.equal(BUILD_TAG, 'haive-benchmark-retrieval:build');
  });

  it('accepts only a digest pinned base', () => {
    const named = `node@sha256:${hex}`;
    assert.equal(baseImageRef({ BENCHMARK_RETRIEVAL_BASE_IMAGE: named }), named);
    assert.equal(
      baseImageRef({ BENCHMARK_RETRIEVAL_BASE_IMAGE: `sha256:${hex}` }),
      `sha256:${hex}`,
    );
    for (const bad of [
      undefined,
      '',
      'node:26',
      'node:26@sha256:short',
      `node@sha256:${hex.slice(1)}`,
      `node@sha256:${hex.toUpperCase()}`,
      `node @sha256:${hex}`,
      `${hex}`,
    ])
      assert.throws(() => baseImageRef({ BENCHMARK_RETRIEVAL_BASE_IMAGE: bad }), String(bad));
  });

  it('accepts only a full sha256 image id', () => {
    assert.equal(imageId(`sha256:${hex}\n`), `sha256:${hex}`);
    for (const bad of ['', hex, `sha256:${hex.slice(1)}`, `sha256:${hex.toUpperCase()}`, 'latest'])
      assert.throws(() => imageId(bad), bad);
  });

  it('builds without pulling or network, the base only from the build argument', () => {
    const base = `node@sha256:${hex}`;
    const args = buildArgs(base, '/ctx');
    assert.ok(args.includes('--pull=false'));
    assert.equal(args[args.indexOf('--network') + 1], 'none');
    assert.equal(args[args.indexOf('--build-arg') + 1], `NODE_IMAGE=${base}`);
    assert.equal(args.filter((a) => a.includes(base)).length, 1);
    assert.equal(args[args.indexOf('-t') + 1], BUILD_TAG);
    assert.equal(args.at(-1), '/ctx');
  });

  it('has a Dockerfile that creates a traversable app directory before the read-only copy', () => {
    assert.match(dockerfile, /^ARG NODE_IMAGE$/m);
    assert.match(dockerfile, /^FROM \$\{NODE_IMAGE\}$/m);
    assert.match(
      dockerfile,
      /^LABEL org\.opencontainers\.image\.title="haive-benchmark-retrieval"/m,
    );
    assert.deepEqual(instructions, [
      'ARG',
      'FROM',
      'ARG',
      'LABEL',
      'RUN',
      'COPY',
      'USER',
      'ENTRYPOINT',
      'HEALTHCHECK',
    ]);
    assert.match(dockerfile, /^RUN mkdir -p \/app && chmod 0755 \/app$/m);
    assert.ok(dockerfile.indexOf('RUN mkdir') < dockerfile.indexOf('COPY --chown'));
    assert.match(
      dockerfile,
      /^COPY --chown=0:0 --chmod=0444 retrieval\.mjs \/app\/retrieval\.mjs$/m,
    );
    assert.match(dockerfile, /^USER 65534:65534$/m);
    assert.match(dockerfile, /^ENTRYPOINT \["node","\/app\/retrieval\.mjs"\]$/m);
    assert.match(dockerfile, /^HEALTHCHECK NONE$/m);
  });
});
