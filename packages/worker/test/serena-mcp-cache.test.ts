import { readdir, readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Database } from '@haive/database';
import {
  ensureComposedImage,
  resolveSandboxImageComposition,
} from '../src/sandbox/composed-image-cache.js';
import { fakeDockerRunner } from './fake-docker-runner.js';

vi.mock('../src/sandbox/sandbox-core-image.js', () => ({ ensureSandboxCoreImage: async () => {} }));
const provider = { name: 'codex' as const, cliVersion: '0.167.2', sandboxDockerfileExtra: null };
function database(enabled: boolean, servers: string[] | null) {
  const enabledRead = vi.fn(async (_options: unknown) => {
    return enabled ? { id: 'provider' } : undefined;
  });
  return {
    enabledRead,
    db: {
      query: {
        tasks: {
          findFirst: async () => ({ userId: 'owner', repositoryId: 'repo', envTemplateId: 'env' }),
        },
        envTemplates: {
          findFirst: async () => ({
            status: 'ready',
            generatedDockerfile: 'FROM ubuntu:24.04',
            declaredDeps: {},
          }),
        },
        repositories: { findFirst: async () => ({ rtkVersion: '1.0.1', lspServers: servers }) },
        cliProviders: { findFirst: enabledRead },
      },
    } as unknown as Database,
  };
}

it.each([true, false])('build context and enabled-provider gate (enabled=%s)', async (enabled) => {
  const { db, enabledRead } = database(enabled, ['typescript', 'php']);
  let body = '';
  const runner = fakeDockerRunner({
    inspect: async () => ({ exists: false, imageId: null }),
    build: async (opts) => {
      body = await readFile(opts.dockerfilePath!, 'utf8');
      if (enabled) {
        for (const name of [
          'serena-mcp-requirements.txt',
          'serena-mcp-build-requirements.txt',
          'install-serena-mcp.sh',
          'serena-typescript-package.json',
          'serena-typescript-package-lock.json',
          'serena-config.json',
          'serena-project.json',
          'serena-context.json',
          'serena-mode.json',
          'serena-system-prompt.json',
        ])
          expect(await readFile(`${opts.contextDir}/${name}`, 'utf8')).not.toBe('');
      }
      return {
        exitCode: 0,
        imageTag: opts.tag,
        imageId: 'built',
        stdout: '',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      };
    },
  });
  await ensureComposedImage(db, 'task', provider, runner);
  expect(body.includes('haive.serena-mcp')).toBe(enabled);
  expect(enabledRead).toHaveBeenCalledOnce();
  const options = enabledRead.mock.calls[0]![0] as {
    where: Parameters<PgDialect['sqlToQuery']>[0];
  };
  expect(new PgDialect().sqlToQuery(options.where).params).toEqual(['owner', 'codex', true]);
});

it.each([{ servers: null }, { servers: [] }])(
  'omits layer and provider query without selection: $servers',
  async ({ servers }) => {
    const { db, enabledRead } = database(true, servers);
    const composition = await resolveSandboxImageComposition(
      db,
      'task',
      provider,
      fakeDockerRunner({ inspect: async () => ({ exists: false, imageId: null }) }),
    );
    expect(composition?.dockerfileBody).not.toContain('haive.serena-mcp');
    expect(enabledRead).not.toHaveBeenCalled();
  },
);

it('does not copy Serena assets for marker text pasted in an environment body', async () => {
  const { db } = database(false, []);
  db.query.envTemplates.findFirst = (async () => ({
    status: 'ready',
    generatedDockerfile: 'FROM ubuntu:24.04\n# haive-serena-mcp-context: pasted',
    declaredDeps: {},
  })) as typeof db.query.envTemplates.findFirst;
  let files: string[] = [];
  await ensureComposedImage(
    db,
    'task',
    provider,
    fakeDockerRunner({
      inspect: async () => ({ exists: false, imageId: null }),
      build: async (opts) => {
        files = await readdir(opts.contextDir);
        return {
          exitCode: 0,
          imageTag: opts.tag,
          imageId: 'built',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      },
    }),
  );
  expect(files).toContain('Dockerfile');
  expect(files.some((name) => name.startsWith('serena-'))).toBe(false);
});
