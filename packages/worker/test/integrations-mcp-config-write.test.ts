import { runCodexInventory } from './support/run-codex-inventory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { configService } from '@haive/shared';
import { resolveMcpExtraFiles } from '../src/queues/cli-exec/resolvers.js';
import { clearTaskAuthPreparationState } from '../src/sandbox/task-auth-volume.js';
import type { DockerRunOpts, DockerRunResult } from '../src/sandbox/docker-runner.js';
import { TOKEN_PATH, UNWIRED_REASON } from './support/integrations-contract.js';
import {
  INV_1,
  INV_2,
  STEP_ROW_ID,
  TASK_ID,
  stampedDatabase,
} from './support/integrations-fixtures.js';

vi.mock('../src/lsp/configured-lsp.js', () => ({ hasReadyLspBridge: async () => false }));

const helper = vi.hoisted(() => ({
  exitCode: 0,
  commands: [] as string[],
  script: null as null | ((opts: DockerRunOpts) => DockerRunResult),
}));
vi.mock('../src/sandbox/docker-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sandbox/docker-runner.js')>();
  return {
    ...actual,
    defaultDockerRunner: {
      ...actual.defaultDockerRunner,
      volumeExists: async () => true,
      inspect: async () => ({ exists: false, imageId: null }),
      run: async (opts: DockerRunOpts) => {
        helper.commands.push(opts.cmd[2]!);
        return (
          helper.script?.(opts) ?? {
            exitCode: helper.exitCode,
            stdout: '',
            stderr: 'boom',
            durationMs: 1,
            timedOut: false,
          }
        );
      },
    },
  };
});

const run = {
  invocationId: INV_1,
  taskStepId: STEP_ROW_ID,
  timeoutMs: 600_000,
};

const resolve = (db: Database, provider: 'codex' | 'gemini', forRun?: typeof run) =>
  resolveMcpExtraFiles(
    db,
    TASK_ID,
    provider,
    '/haive/workdir',
    'img:tag',
    'full',
    false,
    true,
    forRun,
  );

const paths = (files: Array<{ containerPath: string }>) => files.map((f) => f.containerPath);

async function failure(attempt: Promise<unknown>): Promise<string> {
  const err = await attempt.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  const message = (err as Error).message;
  expect(message.startsWith(`${UNWIRED_REASON}: `)).toBe(true);
  return message;
}

beforeEach(() => {
  process.env.CONFIG_ENCRYPTION_KEY = 'integrations-mcp-config-write-test-secret';
  delete process.env.RAG_API_INTERNAL_URL;
  helper.exitCode = 0;
  helper.commands = [];
  helper.script = null;
  clearTaskAuthPreparationState(TASK_ID);
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
  vi.spyOn(configService, 'getNumber').mockImplementation(async (_key, fallback = 0) => fallback);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CONFIG_ENCRYPTION_KEY;
  clearTaskAuthPreparationState(TASK_ID);
});

describe.each(['gemini'] as const)(
  'a stamped run, through the real legacy cleanup helper, for %s',
  (provider) => {
    it('[W3] fails when legacy cleanup fails and retries the cleanup', async () => {
      helper.exitCode = 1;
      expect(await failure(resolve(stampedDatabase(), provider, run))).toContain(
        'legacy Gemini MCP entries could not be cleared from the task volume',
      );

      helper.exitCode = 0;
      const { files } = await resolve(stampedDatabase(), provider, { ...run, invocationId: INV_2 });
      expect(paths(files)).toContain(TOKEN_PATH);
      expect(helper.commands).toHaveLength(2);
    });

    it('[W2] goes on, without a second helper run, for another invocation of the task, whose entry is the same', async () => {
      const first = await resolve(stampedDatabase(), provider, run);
      expect(paths(first.files)).toContain(TOKEN_PATH);
      expect(helper.commands).toHaveLength(1);

      const second = await resolve(stampedDatabase(), provider, { ...run, invocationId: INV_2 });
      expect(paths(second.files)).toContain(TOKEN_PATH);
      expect(helper.commands).toHaveLength(1);
    });

    it('[W3] lets a run with no stamp go on when the helper fails', async () => {
      helper.exitCode = 1;
      const { files } = await resolve(stampedDatabase(null), provider, run);
      expect(paths(files)).not.toContain(TOKEN_PATH);
      expect(helper.commands).toHaveLength(1);
    });
  },
);

describe('Codex private run delivery', () => {
  it('fails with the named unwired cause only when the required entry fails', async () => {
    const { files } = await resolve(stampedDatabase(), 'codex', run);
    expect(helper.commands).toHaveLength(0);
    const failed = runCodexInventory(files, 'haive-integrations');
    expect(failed.status).toBe(98);
    expect(failed.stderr).toContain('integrations-unwired');
    expect(failed.stderr).toContain('haive-integrations');
    expect(failed.stderr).toContain('native failure');
    expect(runCodexInventory(files, '').status).toBe(0);
  });
  it('continues when only an optional entry fails', async () => {
    const { files } = await resolve(stampedDatabase(null), 'codex', run);
    expect(helper.commands).toHaveLength(0);
    expect(runCodexInventory(files, 'filesystem').status).toBe(0);
  });
});
