import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { serializeError } from '@haive/shared/logger';
import { ToolOutputError } from '../src/tool-output-error.js';
import { resolveSandboxImageTag } from '../src/queues/cli-exec/images.js';
import { ensureComposedImage } from '../src/sandbox/composed-image-cache.js';
import {
  composeSandboxImage,
  SANDBOX_CORE_IMAGE,
  type ComposeInput,
} from '../src/sandbox/image-composer.js';
import type { DockerBuildOpts } from '../src/sandbox/docker-runner.js';
import { ensureSandboxCoreImage } from '../src/sandbox/sandbox-core-image.js';
import { fakeDockerRunner } from './fake-docker-runner.js';

const realContext = process.env.SANDBOX_CORE_CONTEXT;
beforeAll(() => {
  process.env.SANDBOX_CORE_CONTEXT = fileURLToPath(
    new URL('./fixtures/git-mcp-context', import.meta.url),
  );
});
afterAll(() => {
  if (realContext === undefined) delete process.env.SANDBOX_CORE_CONTEXT;
  else process.env.SANDBOX_CORE_CONTEXT = realContext;
});

vi.mock('../src/sandbox/sandbox-core-image.js', async (original) => ({
  ...(await original<object>()),
  ensureSandboxCoreImage: vi.fn(async () => {}),
}));

const EXTRA = `RUN echo from ${SANDBOX_CORE_IMAGE}`;
const provider = {
  id: 'p',
  userId: 'u',
  name: 'claude-code' as const,
  cliVersion: '1.2.3',
  sandboxDockerfileExtra: null as string | null,
  enabled: true,
  wrapperContent: null,
  envVars: null,
};
const namingProvider = { ...provider, sandboxDockerfileExtra: EXTRA };
const plainBody = 'FROM node:22\nWORKDIR /app\nRUN echo hi\n';
const copyBody = `FROM node:22\nWORKDIR /app\nCOPY composer.json composer.lock ./\nRUN composer install\n`;
const nodeBody = 'FROM node:22\nRUN echo hi\n';
const coreBody = `FROM ${SANDBOX_CORE_IMAGE}\nRUN echo x\n`;
const ENV_TAG = 'haive-env:abc123';
const ENV_ID = 'sha256:envid1';
const CORE_ID = 'sha256:core';
const env = { ref: ENV_TAG, imageId: ENV_ID };
const contract2 = {
  lspInstallContractVersion: 2,
  lspServers: ['php-extended'],
  lspServerVersions: { php: '1.18.4' },
};
const compose = (envBody: string | null, extra: Partial<ComposeInput> = {}, extraText?: string) =>
  composeSandboxImage({
    envTemplateDockerfile: envBody,
    provider: {
      name: 'claude-code',
      cliVersion: '1.2.3',
      sandboxDockerfileExtra: extraText ?? null,
    },
    rtkVersion: '0.42.4',
    ...extra,
  });

interface EnvRow {
  imageTag: string | null;
  builtImageId: string | null;
}
const okRow: EnvRow = { imageTag: ENV_TAG, builtImageId: ENV_ID };
function database(declaredDeps: unknown, envBody: string, row: EnvRow, prov = provider) {
  return {
    query: {
      tasks: {
        findFirst: async () => ({
          id: 't',
          userId: 'u',
          envTemplateId: 'env',
          repositoryId: 'repo',
          metadata: {},
        }),
      },
      envTemplates: {
        findFirst: async () => ({
          id: 'env',
          status: 'ready',
          generatedDockerfile: envBody,
          declaredDeps,
          ...row,
        }),
      },
      cliProviders: { findFirst: async () => prov },
      repositories: { findFirst: async () => ({ rtkVersion: '0.42.4' }) },
      toolPackageVersions: {
        findFirst: async () => {
          throw new Error('pinned RTK must not query latest');
        },
      },
      taskSteps: { findFirst: async () => undefined },
    },
  } as unknown as Database;
}
const result = (opts: DockerBuildOpts) => ({
  exitCode: 0,
  imageTag: opts.tag,
  imageId: 'sha256:built',
  stdout: '',
  stderr: '',
  error: undefined,
  timedOut: false,
  durationMs: 1,
});
function dockerLike(cachedTag?: string) {
  const images = new Set<string>([SANDBOX_CORE_IMAGE]);
  if (cachedTag) images.add(cachedTag);
  const build = vi.fn(async (opts: DockerBuildOpts) => {
    await readFile(opts.dockerfilePath!, 'utf8');
    await readdir(opts.contextDir);
    images.add(opts.tag);
    return result(opts);
  });
  const inspect = vi.fn(async (ref: string) => {
    if (ref === ENV_TAG) return { exists: true, imageId: ENV_ID };
    if (ref === SANDBOX_CORE_IMAGE) return { exists: true, imageId: CORE_ID };
    return { exists: images.has(ref), imageId: images.has(ref) ? 'sha256:x' : null };
  });
  const remove = vi.fn(async (ref: string) => {
    images.delete(ref);
    return { ok: true, stderr: '' };
  });
  return fakeDockerRunner({ build, inspect, remove });
}

beforeEach(() => {
  vi.mocked(ensureSandboxCoreImage).mockClear();
});

const LEGACY_DEPS = [{}, { lspInstallContractVersion: 1 }];

describe('launch: the core image is ensured only for a composition that names it', () => {
  it.each(LEGACY_DEPS)('B1 declaredDeps %j on its environment image', async (declared) => {
    const tag = await resolveSandboxImageTag(
      database(declared, plainBody, okRow),
      't',
      provider,
      dockerLike(),
    );
    expect(ensureSandboxCoreImage).not.toHaveBeenCalled();
    expect(tag).toBe(compose(plainBody, { environmentImage: env }).tag);
  });
  it('reports a cold composed shell image and stays silent on reuse', async () => {
    const db = database({}, plainBody, okRow);
    const runner = dockerLike();
    const building = vi.fn();
    const tag = await resolveSandboxImageTag(db, 't', provider, runner, building);
    expect(building).toHaveBeenCalledOnce();
    expect(await resolveSandboxImageTag(db, 't', provider, runner, building)).toBe(tag);
    expect(building).toHaveBeenCalledOnce();
  });
  it('notifies a terminal while an agent still holds the composed tag lock', async () => {
    const db = database({}, plainBody, okRow);
    const runner = dockerLike();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const build = runner.build;
    runner.build = vi.fn(async (opts) => {
      started.resolve();
      await release.promise;
      return build(opts);
    });
    const agent = resolveSandboxImageTag(db, 't', provider, runner);
    await started.promise;
    const building = vi.fn();
    const terminal = resolveSandboxImageTag(db, 't', provider, runner, building);
    await new Promise((resolve) => setImmediate(resolve));
    const beforeRelease = building.mock.calls.length;
    release.resolve();
    expect(await terminal).toBe(await agent);
    expect(beforeRelease).toBe(1);
    expect(building).toHaveBeenCalledOnce();
    expect(runner.build).toHaveBeenCalledOnce();
  });

  it('notifies both the starter and a late joiner during a stale core rebuild', async () => {
    const db = database({}, coreBody, { imageTag: null, builtImageId: null });
    const runner = dockerLike();
    const { ensureSandboxCoreImage: ensure } = await vi.importActual<
      typeof import('../src/sandbox/sandbox-core-image.js')
    >('../src/sandbox/sandbox-core-image.js');
    vi.mocked(ensureSandboxCoreImage).mockImplementationOnce(ensure).mockImplementationOnce(ensure);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const build = runner.build;
    runner.build = async (opts) => {
      if (opts.tag !== SANDBOX_CORE_IMAGE) return build(opts);
      started.resolve();
      await release.promise;
      return result(opts);
    };
    const first = vi.fn();
    const second = vi.fn();
    const a = resolveSandboxImageTag(db, 't', provider, runner, first);
    await started.promise;
    const b = resolveSandboxImageTag(db, 't', provider, runner, second);
    await new Promise((resolve) => setImmediate(resolve));
    const beforeRelease = [first.mock.calls.length, second.mock.calls.length];
    release.resolve();
    expect(await a).toBe(await b);
    expect(beforeRelease).toEqual([1, 1]);
  });

  it('B2 a pasted body on another image', async () => {
    const tag = await resolveSandboxImageTag(
      database({}, nodeBody, { imageTag: null, builtImageId: ENV_ID }),
      't',
      provider,
      dockerLike(),
    );
    expect(ensureSandboxCoreImage).not.toHaveBeenCalled();
    expect(tag).toBe(compose(nodeBody, { baseImageId: CORE_ID }).tag);
  });
  it('B3 a pasted body on the core image', async () => {
    const tag = await resolveSandboxImageTag(
      database({}, coreBody, { imageTag: null, builtImageId: ENV_ID }),
      't',
      provider,
      dockerLike(),
    );
    expect(ensureSandboxCoreImage).toHaveBeenCalledTimes(1);
    expect(tag).toBe(compose(coreBody, { baseImageId: CORE_ID }).tag);
  });
  it('serves the cached tag for the existing core when its rebuild fails', async () => {
    const tag = compose(coreBody, { baseImageId: CORE_ID }).tag;
    const runner = dockerLike(tag);
    vi.mocked(ensureSandboxCoreImage).mockRejectedValueOnce(new Error('offline'));
    await expect(
      resolveSandboxImageTag(
        database({}, coreBody, { imageTag: null, builtImageId: null }),
        't',
        provider,
        runner,
      ),
    ).resolves.toBe(tag);
    expect(runner.build).not.toHaveBeenCalled();
  });

  it('surfaces the ensure error when the core is missing even with a cached no-id tag', async () => {
    const runner = dockerLike(compose(coreBody).tag);
    vi.mocked(runner.inspect).mockResolvedValueOnce({ exists: false, imageId: null });
    const cause = new Error('offline');
    vi.mocked(ensureSandboxCoreImage).mockRejectedValueOnce(cause);
    await expect(
      resolveSandboxImageTag(
        database({}, coreBody, { imageTag: null, builtImageId: null }),
        't',
        provider,
        runner,
      ),
    ).rejects.toBe(cause);
    expect(runner.inspect).toHaveBeenCalledExactlyOnceWith(SANDBOX_CORE_IMAGE);
    expect(runner.build).not.toHaveBeenCalled();
  });

  it('surfaces a failed core rebuild on a composed cache miss before building', async () => {
    const runner = dockerLike();
    const cause = new ToolOutputError('Sandbox base image could not be built: controlled detail');
    vi.mocked(ensureSandboxCoreImage).mockRejectedValueOnce(cause);
    const failure = await resolveSandboxImageTag(
      database({}, coreBody, { imageTag: null, builtImageId: null }),
      't',
      provider,
      runner,
    ).catch((error: unknown) => error);
    expect(failure).toBe(cause);
    expect(JSON.stringify(serializeError(failure))).not.toContain('controlled detail');
    expect(runner.inspect).toHaveBeenCalledWith(compose(coreBody, { baseImageId: CORE_ID }).tag);
    expect(runner.build).not.toHaveBeenCalled();
  });

  it('B4 an environment image with an extra naming the core', async () => {
    const tag = await resolveSandboxImageTag(
      database({}, plainBody, okRow, namingProvider),
      't',
      namingProvider,
      dockerLike(),
    );
    expect(ensureSandboxCoreImage).toHaveBeenCalledTimes(1);
    const named = compose(plainBody, { environmentImage: env, baseImageId: CORE_ID }, EXTRA);
    expect(tag).toBe(named.tag);
    expect(tag).not.toBe(
      compose(plainBody, { environmentImage: env, baseImageId: 'sha256:other' }, EXTRA).tag,
    );
  });
});

describe('verification: contract 2 ensures the core image only for a composition that names it', () => {
  const deps = contract2;
  it('C1 an environment image alone', async () => {
    const tag = await ensureComposedImage(
      database(deps, copyBody, okRow),
      't',
      provider,
      dockerLike(),
    );
    expect(ensureSandboxCoreImage).not.toHaveBeenCalled();
    expect(tag).toBe('haive-sandbox:ee0f9802e3b7c479');
    expect(tag).toBe(compose(copyBody, { ...contract2, environmentImage: env }).tag);
  });
  it('stops verification on a core ensure failure and hides bound values', async () => {
    const runner = dockerLike();
    const cause = Object.assign(new Error('private value'), { params: ['private value'] });
    vi.mocked(ensureSandboxCoreImage).mockRejectedValueOnce(cause);
    await expect(
      ensureComposedImage(
        database(deps, plainBody, okRow, namingProvider),
        't',
        namingProvider,
        runner,
      ),
    ).rejects.toThrow(/^Database operation failed$/);
    expect(runner.build).not.toHaveBeenCalled();
  });

  it('C2 an environment image with an extra naming the core', async () => {
    await ensureComposedImage(
      database(deps, plainBody, okRow, namingProvider),
      't',
      namingProvider,
      dockerLike(),
    );
    expect(ensureSandboxCoreImage).toHaveBeenCalledTimes(1);
  });
});

describe('D hash parity', () => {
  it('tags are pinned', () => {
    const kinds: Record<string, string> = {
      envNull: compose(null).tag,
      envNullBase: compose(null, { baseImageId: CORE_ID }).tag,
      b1: compose(plainBody, { environmentImage: env }).tag,
      b2: compose(nodeBody, { baseImageId: CORE_ID }).tag,
      b3: compose(coreBody, { baseImageId: CORE_ID }).tag,
      b4: compose(plainBody, { environmentImage: env, baseImageId: CORE_ID }, EXTRA).tag,
      c1: compose(copyBody, { ...contract2, environmentImage: env }).tag,
      c2: compose(copyBody, { ...contract2, environmentImage: env, baseImageId: CORE_ID }, EXTRA)
        .tag,
    };
    expect(kinds).toEqual({
      envNull: 'haive-sandbox:64881a8fed51baad',
      envNullBase: 'haive-sandbox:173ea82207d681b1',
      b1: 'haive-sandbox:9abf473735c5e242',
      b2: 'haive-sandbox:57c799453a089d09',
      b3: 'haive-sandbox:049e3d8ca8b6f6c6',
      b4: 'haive-sandbox:b68fb5c876904cf3',
      c1: 'haive-sandbox:ee0f9802e3b7c479',
      c2: 'haive-sandbox:b73d1387027e3bfe',
    });
  });
});
