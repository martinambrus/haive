import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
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

  // Run the real CLI and bundler; only Docker is replaced by an argv-recording executable.
  function builtWithFakeDocker(tagFailure = false) {
    const dir = mkdtempSync(join(tmpdir(), 'haive-retrieval-build-test-'));
    const log = join(dir, 'argv.jsonl');
    const id = `sha256:${hex}`;
    const base = `node@sha256:${'c'.repeat(64)}`;
    try {
      writeFileSync(
        join(dir, 'docker'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'image' && args[1] === 'inspect' && args[2] === '${BUILD_TAG}') {
  process.stdout.write('${id}\\n');
}
if (args[0] === 'image' && args[1] === 'tag' && process.env.TAG_FAILURE === '1') process.exit(19);
`,
        { mode: 0o755 },
      );
      const result = spawnSync(
        process.execPath,
        [join(root, 'scripts/build-benchmark-retrieval.mjs')],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
            BENCHMARK_RETRIEVAL_BASE_IMAGE: base,
            ARGV_LOG: log,
            TAG_FAILURE: tagFailure ? '1' : '0',
          },
        },
      );
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      return { result, calls, id, base };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('tags the built id durably before printing it, without a Docker daemon', () => {
    const { result, calls, id, base } = builtWithFakeDocker();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${id}\n`);
    const context = calls[1].at(-1);
    assert.deepEqual(calls, [
      ['image', 'inspect', base],
      buildArgs(base, context),
      ['image', 'inspect', BUILD_TAG, '--format', '{{.Id}}'],
      ['image', 'tag', id, `haive-benchmark-retrieval:${hex}`],
    ]);
    assert.equal(existsSync(context), false);
  });

  it('prints no id when its durable tag cannot be created', () => {
    const { result, calls, id } = builtWithFakeDocker(true);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(calls.at(-1), ['image', 'tag', id, `haive-benchmark-retrieval:${hex}`]);
    assert.equal(existsSync(calls[1].at(-1)), false);
  });
});
