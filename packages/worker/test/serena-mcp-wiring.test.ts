import { randomBytes } from 'node:crypto';
import type { Database } from '@haive/database';
import { configService } from '@haive/shared';
import { ONBOARDING_TOOLING_SCHEMA_VERSION } from '@haive/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMcpExtraFiles } from '../src/queues/cli-exec/resolvers.js';
import type { DockerRunner } from '../src/sandbox/docker-runner.js';
import { SERENA_MCP_IMAGE_LABEL, SERENA_MCP_VERSION } from '../src/sandbox/serena-mcp-pin.js';

vi.mock('../src/lsp/configured-lsp.js', () => ({ hasReadyLspBridge: async () => false }));

const db = {
  query: {
    tasks: {
      findFirst: async () => ({
        envTemplateId: null,
        repositoryId: 'repo-1',
        customSteps: null,
        type: 'workflow',
      }),
    },
    repositories: {
      findFirst: async () => ({
        lspServers: ['php'],
        onboardingTooling: {
          schemaVersion: ONBOARDING_TOOLING_SCHEMA_VERSION,
          tooling: { ragMode: 'internal' },
        },
      }),
    },
    envTemplates: { findFirst: async () => undefined },
    taskSteps: { findFirst: async () => undefined },
    taskEvents: { findMany: async () => [] },
    cliInvocations: { findFirst: async () => undefined },
  },
  insert: () => ({ values: async () => undefined }),
  select: () => ({
    from: () => ({
      innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
    }),
  }),
} as unknown as Database;

beforeEach(() => {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.spyOn(configService, 'getNumber').mockImplementation(async (_key, fallback) => fallback!);
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (_key, fallback) => fallback!);
});

let images = 0;
const runner = (label: boolean) =>
  ({
    inspect: async () => ({
      exists: true,
      imageId: `sha256:wiring-${++images}`,
      labels: label ? { [SERENA_MCP_IMAGE_LABEL]: SERENA_MCP_VERSION } : {},
    }),
    run: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
  }) as unknown as DockerRunner;

async function resolve(provider: 'antigravity' | 'claude-code', label: boolean) {
  const mcp = await resolveMcpExtraFiles(
    db,
    'task-1',
    provider,
    '/haive/workdir',
    'img:tag',
    'full',
    true,
    true,
    undefined,
    undefined,
    undefined,
    runner(label),
  );
  const config = mcp.files.find(
    (f) => f.containerPath.endsWith('mcp_config.json') || f.containerPath === '/haive/mcp.json',
  );
  return { mcp, servers: JSON.parse(config!.content).mcpServers as Record<string, unknown> };
}

describe('haive-serena in resolveMcpExtraFiles', () => {
  it('declares the server for the worktree when the image holds it', async () => {
    const { mcp, servers } = await resolve('antigravity', true);
    expect(servers['haive-serena']).toEqual({
      command: '/opt/haive-serena-2.1.0/bin/haive-serena',
      args: ['/haive/workdir'],
    });
    expect(mcp.serenaDeclared).toBe(true);
  });

  it('declares nothing when the image lacks the layer', async () => {
    const { mcp, servers } = await resolve('antigravity', false);
    expect(servers).not.toHaveProperty('haive-serena');
    expect(mcp.serenaDeclared).toBeUndefined();
  });

  it.each([
    [true, '1'],
    [false, '0'],
  ])('tells haive-rag whether navigation exists, layer=%s', async (label, expected) => {
    const { servers } = await resolve('antigravity', label);
    expect(servers['haive-rag']).toMatchObject({ env: { HAIVE_LSP_AVAILABLE: expected } });
  });

  it('leaves claude unchanged', async () => {
    const { mcp, servers } = await resolve('claude-code', true);
    expect(servers).not.toHaveProperty('haive-serena');
    expect(mcp.serenaDeclared).toBeUndefined();
  });
});
