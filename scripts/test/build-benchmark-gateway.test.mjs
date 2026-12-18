import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildArgs, imageId, pinnedSquidImage } from '../build-benchmark-gateway.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const gatewaySource = readFileSync(
  join(root, 'packages/worker/src/sandbox/egress-gateway.ts'),
  'utf8',
);
const dockerfile = readFileSync(join(root, 'docker/benchmark-gateway/Dockerfile'), 'utf8');
const hex = 'a'.repeat(64);

describe('build-benchmark-gateway', () => {
  it('reads the digest the sandbox gateway pins', () => {
    const pinned = pinnedSquidImage(gatewaySource);
    assert.match(pinned, /^ubuntu\/squid@sha256:[0-9a-f]{64}$/);
    assert.ok(gatewaySource.includes(`'${pinned}'`));
  });

  it('refuses a tag or a missing pin', () => {
    assert.throws(() => pinnedSquidImage("const DEFAULT_SQUID_IMAGE = 'ubuntu/squid:latest';"));
    assert.throws(() => pinnedSquidImage('const OTHER = 1;'));
    assert.throws(() =>
      pinnedSquidImage(`const DEFAULT_SQUID_IMAGE = 'ubuntu/squid@sha256:${hex.slice(1)}';`),
    );
  });

  it('accepts only a full sha256 image id', () => {
    assert.equal(imageId(`sha256:${hex}\n`), `sha256:${hex}`);
    for (const bad of ['', hex, `sha256:${hex.slice(1)}`, `sha256:${hex.toUpperCase()}`, 'latest'])
      assert.throws(() => imageId(bad), bad);
  });

  it('builds without pulling or network, from the pinned digest only', () => {
    const args = buildArgs(`ubuntu/squid@sha256:${hex}`);
    assert.ok(args.includes('--pull=false'));
    assert.equal(args[args.indexOf('--network') + 1], 'none');
    assert.equal(args[args.indexOf('--build-arg') + 1], `SQUID_IMAGE=ubuntu/squid@sha256:${hex}`);
  });

  it('has a Dockerfile whose base comes only from the build argument and runs nothing', () => {
    assert.match(dockerfile, /^ARG SQUID_IMAGE$/m);
    assert.match(dockerfile, /^FROM \$\{SQUID_IMAGE\}$/m);
    assert.doesNotMatch(dockerfile, /^(RUN|COPY|ADD|USER|ENTRYPOINT|CMD|EXPOSE)\b/m);
  });
});
