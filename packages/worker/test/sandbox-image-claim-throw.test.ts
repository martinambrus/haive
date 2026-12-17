import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const docker = vi.hoisted(() => ({ inspect: vi.fn(), build: vi.fn(), remove: vi.fn() }));
const images = vi.hoisted(() => ({
  markProvidersReady: vi.fn(async () => ({ self: true, replaced: [] as string[] })),
  withImageTagLock: vi.fn(<T>(_tag: string, fn: () => Promise<T>) => fn()),
  removeOrphanedPreviousImage: vi.fn(async () => ({ removed: false, reason: 'no-previous' })),
  probeCliPath: vi.fn(),
}));

vi.mock('../src/sandbox/docker-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sandbox/docker-runner.js')>();
  return { ...actual, defaultDockerRunner: { ...actual.defaultDockerRunner, ...docker } };
});
vi.mock('../src/sandbox/image-cache.js', () => ({
  resolveImageTag: () => ({ tag: 'haive-cli-claude:1.0.0', shared: true, dockerfileLines: [] }),
  renderDockerfile: () => 'FROM haive-cli-sandbox:latest\n',
}));
vi.mock('../src/sandbox/sandbox-core-image.js', () => ({
  ensureSandboxCoreImage: async () => {},
  SANDBOX_CORE_IMAGE_HEADLINE: 'x',
}));
vi.mock('../src/queues/cli-exec/images.js', () => images);

import { handleBuildSandboxImageJob } from '../src/queues/cli-exec/handlers.js';

function fakeDb(writes: Record<string, unknown>[]): Database {
  const provider = { id: 'p1', name: 'claude-code', cliVersion: '1.0.0', sandboxImageTag: null };
  const update = () => ({
    set: (patch: Record<string, unknown>) => {
      writes.push(patch);
      return { where: async () => {} };
    },
  });
  return {
    query: { cliProviders: { findFirst: async () => provider } },
    update,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        select: () => ({ from: () => ({ where: () => ({ for: async () => [provider] }) }) }),
        update,
      }),
  } as unknown as Database;
}

beforeEach(() => {
  for (const f of [...Object.values(docker), ...Object.values(images)]) f.mockClear();
  docker.inspect.mockResolvedValue({ exists: true, imageId: 'sha256:old' });
});

describe('a throw on the cache-hit path', () => {
  it('ends a failing claim as a failed row and an ok:false result', async () => {
    docker.inspect.mockRejectedValue(new Error('docker inspect exploded'));
    const writes: Record<string, unknown>[] = [];
    const result = await handleBuildSandboxImageJob(fakeDb(writes), {
      providerId: 'p1',
      userId: 'u',
      force: false,
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('exploded') });
    expect(writes.at(-1)).toMatchObject({
      sandboxImageBuildStatus: 'failed',
      sandboxImageBuildError: expect.stringContaining('exploded'),
    });
  });

  it('ends a failing removal of the replaced image the same way', async () => {
    images.markProvidersReady.mockResolvedValueOnce({ self: true, replaced: ['old:tag'] });
    images.removeOrphanedPreviousImage.mockRejectedValueOnce(new Error('remove exploded'));
    const writes: Record<string, unknown>[] = [];
    const result = await handleBuildSandboxImageJob(fakeDb(writes), {
      providerId: 'p1',
      userId: 'u',
      force: false,
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('exploded') });
    expect(writes.at(-1)).toMatchObject({
      sandboxImageBuildStatus: 'failed',
      sandboxImageBuildError: expect.stringContaining('exploded'),
    });
  });
});
