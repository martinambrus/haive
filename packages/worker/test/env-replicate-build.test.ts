import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { serializeError } from '@haive/shared/logger';
import { logger } from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { createBuildImageStep } from '../src/step-engine/steps/env-replicate/03-build-image.js';
import {
  buildSmokeChecks,
  createVerifyEnvironmentStep,
  MAX_OTHER_CHECK_FAILURES,
  otherCheckFailures,
  type SmokeCheck,
} from '../src/step-engine/steps/env-replicate/04-verify-environment.js';
import type {
  DockerBuildOpts,
  DockerRunner,
  DockerRunResult,
} from '../src/sandbox/docker-runner.js';
import { fakeDockerRunner } from './fake-docker-runner.js';

const envTemplateId = '33333333-3333-4333-8333-333333333333';

function makeStubCtx(declaredDeps: Record<string, unknown> = {}): {
  ctx: StepContext;
  updates: Record<string, unknown>[];
} {
  const updates: Record<string, unknown>[] = [];
  const fake = createFakeDb({
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    envTemplates: schema.envTemplates,
  });
  fake.insert(schema.envTemplates, {
    id: '44444444-4444-4444-8444-444444444444',
    declaredDeps: { database: { kind: 'postgres' } },
  });
  fake.insert(schema.envTemplates, { id: envTemplateId, declaredDeps });
  fake.insert(schema.tasks, { id: '11111111-2222-3333-4444-555555555555', status: 'running' });
  fake.insert(schema.taskSteps, { id: '22222222-2222-4222-8222-222222222222', status: 'running' });
  const db = {
    query: fake.db.query,
    transaction: fake.db.transaction.bind(fake.db),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          updates.push(values);
        },
      }),
    }),
  } as unknown as Database;
  return {
    ctx: {
      taskId: '11111111-2222-3333-4444-555555555555',
      taskStepId: '22222222-2222-4222-8222-222222222222',
      userId: 'user-1',
      repoPath: '/tmp/repo',
      workspacePath: '/tmp/repo',
      cliProviderId: null,
      db,
      logger: logger.child({ test: 'env-replicate-build' }),
      emitProgress: async () => {},
      sandboxWorkdir: '/haive/workdir',
      round: 0,
      signal: new AbortController().signal,
      throwIfCancelled: () => {},
    },
    updates,
  };
}

describe('createBuildImageStep.apply', () => {
  it('skips build when image exists and forceRebuild is false', async () => {
    const stubRunner = fakeDockerRunner({
      build: async () => {
        throw new Error('runner.build should not be called on skip');
      },
      run: async () => {
        throw new Error('runner.run should not be called');
      },
    });
    const step = createBuildImageStep(stubRunner);
    const { ctx, updates } = makeStubCtx();
    const result = await step.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: {
        envTemplateId: 'env-1',
        name: 'task-abcdef01',
        baseImage: 'ubuntu:24.04',
        dockerfile: 'FROM ubuntu:24.04\n',
        currentImageId: 'sha256:abc',
        status: 'ready',
      },
      formValues: { imageTag: 'haive-env-test:latest', forceRebuild: false },
    });
    expect(result.skipped).toBe(true);
    expect(result.imageId).toBe('sha256:abc');
    expect(updates).toEqual([]);
  });

  it('builds the image and updates status to ready on success', async () => {
    const calls: DockerBuildOpts[] = [];
    const stubRunner = fakeDockerRunner({
      build: async (opts) => {
        calls.push(opts);
        const contents = await readFile(opts.dockerfilePath!, 'utf8');
        expect(contents).toContain('FROM ubuntu:24.04');
        return {
          exitCode: 0,
          imageTag: opts.tag,
          imageId: 'sha256:xyz',
          durationMs: 123,
          stderr: '',
          timedOut: false,
        };
      },
      run: async () => ({
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
      }),
    });
    const step = createBuildImageStep(stubRunner);
    const { ctx, updates } = makeStubCtx();
    const result = await step.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: {
        envTemplateId: 'env-2',
        name: 'task-deadbeef',
        baseImage: 'ubuntu:24.04',
        dockerfile: 'FROM ubuntu:24.04\nRUN echo hello\n',
        currentImageId: null,
        status: 'pending',
      },
      formValues: { imageTag: 'haive-env-foo:latest', forceRebuild: true },
    });
    expect(result.skipped).toBe(false);
    expect(result.imageId).toBe('sha256:xyz');
    expect(result.imageTag).toBe('haive-env-foo:latest');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tag).toBe('haive-env-foo:latest');
    expect(updates).toHaveLength(2);
    expect(updates[0]!.status).toBe('building');
    expect(updates[1]!.status).toBe('ready');
    expect(updates[1]!.builtImageId).toBe('sha256:xyz');
  });

  it('throws and marks status failed when build exits non-zero', async () => {
    const stubRunner = fakeDockerRunner({
      build: async () => ({
        exitCode: 1,
        imageTag: 'haive-env:bad',
        imageId: null,
        durationMs: 50,
        stderr: 'build failed: package not found',
        timedOut: false,
      }),
      run: async () => {
        throw new Error('no');
      },
    });
    const step = createBuildImageStep(stubRunner);
    const { ctx, updates } = makeStubCtx();
    const failure = await step
      .apply(ctx, {
        iteration: 0,
        previousIterations: [],
        detected: {
          envTemplateId: 'env-3',
          name: 'task-abc12345',
          baseImage: 'ubuntu:24.04',
          dockerfile: 'FROM ubuntu:24.04\n',
          currentImageId: null,
          status: 'pending',
        },
        formValues: { imageTag: 'haive-env:bad', forceRebuild: true },
      })
      .catch((err: unknown) => err);
    expect(failure).toMatchObject({
      message: 'docker build failed with exit 1: build failed: package not found',
    });
    expect(serializeError(failure)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
    expect(updates).toHaveLength(2);
    expect(updates[0]!.status).toBe('building');
    expect(updates[1]!.status).toBe('failed');
  });
});

describe('createBuildImageStep.detect', () => {
  function makeDetectCtx(row: Record<string, unknown>): StepContext {
    const db = {
      query: {
        tasks: { findFirst: async () => ({ envTemplateId: row.id }) },
        envTemplates: { findFirst: async () => row, findMany: async () => [] },
      },
    } as unknown as Database;
    return {
      taskId: '11111111-2222-3333-4444-555555555555',
      taskStepId: '22222222-2222-4222-8222-222222222222',
      userId: 'user-1',
      repoPath: '/tmp/repo',
      workspacePath: '/tmp/repo',
      cliProviderId: null,
      db,
      logger: logger.child({ test: 'env-replicate-detect' }),
      emitProgress: async () => {},
      sandboxWorkdir: '/haive/workdir',
      round: 0,
      signal: new AbortController().signal,
      throwIfCancelled: () => {},
    };
  }

  const readyRow = {
    id: 'env-1',
    name: 'task-abcdef01',
    baseImage: 'ubuntu:24.04',
    generatedDockerfile: 'FROM ubuntu:24.04\n',
    builtImageId: 'sha256:abc',
    status: 'ready',
  };

  it('rebuilds a ready row whose image vanished (inspect reports missing)', async () => {
    const inspected: string[] = [];
    const runner = fakeDockerRunner({
      build: async () => {
        throw new Error('detect must not build');
      },
      run: async () => {
        throw new Error('detect must not run');
      },
      inspect: async (ref) => {
        inspected.push(ref);
        return { exists: false, imageId: null };
      },
    }) as unknown as DockerRunner;
    const step = createBuildImageStep(runner);
    const detected = await step.detect!(makeDetectCtx(readyRow));
    expect(inspected).toEqual(['sha256:abc']);
    // image gone → treat as not built so apply() rebuilds and self-heals the row
    expect(detected.currentImageId).toBeNull();
    expect(detected.status).toBe('pending');
  });

  it('reuses a ready row whose image still exists', async () => {
    const inspected: string[] = [];
    const runner = fakeDockerRunner({
      build: async () => {
        throw new Error('detect must not build');
      },
      run: async () => {
        throw new Error('detect must not run');
      },
      inspect: async (ref) => {
        inspected.push(ref);
        return { exists: true, imageId: ref };
      },
    }) as unknown as DockerRunner;
    const step = createBuildImageStep(runner);
    const detected = await step.detect!(makeDetectCtx(readyRow));
    expect(inspected).toEqual(['sha256:abc']);
    expect(detected.currentImageId).toBe('sha256:abc');
    expect(detected.status).toBe('ready');
  });

  it('does not inspect a not-yet-built (pending) row', async () => {
    let inspectCalls = 0;
    const runner = fakeDockerRunner({
      build: async () => {
        throw new Error('detect must not build');
      },
      run: async () => {
        throw new Error('detect must not run');
      },
      inspect: async () => {
        inspectCalls += 1;
        return { exists: true, imageId: null };
      },
    }) as unknown as DockerRunner;
    const step = createBuildImageStep(runner);
    const detected = await step.detect!(
      makeDetectCtx({ ...readyRow, builtImageId: null, status: 'pending' }),
    );
    expect(inspectCalls).toBe(0);
    expect(detected.currentImageId).toBeNull();
    expect(detected.status).toBe('pending');
  });
});

describe('createBuildImageStep.form', () => {
  const inertRunner = fakeDockerRunner({
    build: async () => {
      throw new Error('form() must not build');
    },
    run: async () => {
      throw new Error('form() must not run');
    },
  });

  it('omits the rebuild checkbox on the first build and opts into autoSubmitDefaults', () => {
    const step = createBuildImageStep(inertRunner);
    const { ctx } = makeStubCtx();
    const form = step.form!(ctx, {
      envTemplateId: 'env-1',
      name: 'task-abcdef01',
      baseImage: 'ubuntu:24.04',
      dockerfile: 'FROM ubuntu:24.04\n',
      currentImageId: null,
      status: 'pending',
    });
    expect(form).not.toBeNull();
    expect(form!.fields.map((f) => f.id)).toEqual(['imageTag']);
    expect(step.metadata.autoSubmitDefaults).toBe(true);
  });

  it('shows the rebuild checkbox (default false) when an image already exists', () => {
    const step = createBuildImageStep(inertRunner);
    const { ctx } = makeStubCtx();
    const form = step.form!(ctx, {
      envTemplateId: 'env-1',
      name: 'task-abcdef01',
      baseImage: 'ubuntu:24.04',
      dockerfile: 'FROM ubuntu:24.04\n',
      currentImageId: 'sha256:abc',
      status: 'ready',
    });
    const checkbox = form!.fields.find((f) => f.id === 'forceRebuild');
    expect(checkbox).toBeDefined();
    expect(checkbox && 'default' in checkbox ? checkbox.default : undefined).toBe(false);
  });
});

describe('buildSmokeChecks', () => {
  it('produces checks for each declared runtime plus a shell probe', () => {
    const checks = buildSmokeChecks({ runtimes: ['node', 'php'] });
    const ids = checks.map((c) => c.id);
    expect(ids).toContain('node');
    expect(ids).toContain('php');
    expect(ids).toContain('bash');
  });

  it('adds a postgres client check when database.kind is postgres', () => {
    const checks = buildSmokeChecks({ database: { kind: 'postgres' } });
    const pg = checks.find((c) => c.id === 'db-postgres');
    expect(pg?.cmd).toEqual(['psql', '--version']);
  });

  it('adds non-invoking executable checks for every offered LSP server', () => {
    const checks = buildSmokeChecks({
      lspServers: [
        'intelephense-extended',
        'vtsls',
        'pyright',
        'gopls',
        'rust-analyzer',
        'solargraph',
        'jdtls',
      ],
    });
    const lspChecks = checks.filter((check) => check.id.startsWith('lsp-'));
    expect(lspChecks.map((check) => check.id)).toEqual([
      'lsp-intelephense',
      'lsp-vtsls',
      'lsp-pyright',
      'lsp-gopls',
      'lsp-rust-analyzer',
      'lsp-solargraph',
      'lsp-jdtls',
    ]);
    expect(lspChecks.every((check) => check.cmd[0] === 'sh' && check.cmd[1] === '-c')).toBe(true);
    expect(lspChecks.find((check) => check.id === 'lsp-intelephense')?.cmd).toEqual([
      'sh',
      '-c',
      'command -v intelephense',
    ]);
    expect(lspChecks.flatMap((check) => check.cmd)).not.toContain('--version');
  });

  it('returns only the shell probe when nothing is declared', () => {
    const checks = buildSmokeChecks({});
    expect(checks.map((c) => c.id)).toEqual(['bash']);
  });

  it('skips PHP and DB-client checks for a DDEV project — they live in DDEV, not the sandbox', () => {
    const checks = buildSmokeChecks({
      runtimes: ['php'],
      lspServers: ['intelephense'],
      database: { kind: 'mariadb' },
      containerTool: 'ddev',
    });
    const ids = checks.map((c) => c.id);
    expect(ids).not.toContain('php');
    expect(ids).not.toContain('db-mysql');
    // the node-based PHP LSP + shell probe ARE in the tools-only sandbox
    expect(ids).toContain('lsp-intelephense');
    expect(ids).toContain('bash');
  });
});

describe('PHP database verification', () => {
  function verify(
    kind: string,
    modules: string,
    {
      listingResult = {},
      versionExit = 0,
      declaredDeps = {},
    }: {
      listingResult?: Partial<DockerRunResult>;
      versionExit?: number;
      declaredDeps?: Record<string, unknown>;
    } = {},
  ) {
    const { ctx, updates } = makeStubCtx(declaredDeps);
    const calls: string[][] = [];
    const step = createVerifyEnvironmentStep(
      fakeDockerRunner({
        run: async ({ cmd }) => {
          calls.push(cmd);
          const listing = cmd[1] === '-m';
          return {
            exitCode: cmd[1] === '--version' ? versionExit : 0,
            stdout: listing ? modules : 'PHP 8.3',
            stderr: '',
            timedOut: false,
            durationMs: 1,
            ...(listing ? listingResult : {}),
          };
        },
      }),
    );
    const checks = buildSmokeChecks({ runtimes: ['php'], database: { kind } });
    const result = step.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: { envTemplateId, imageRef: 'image', checks },
      formValues: { selectedChecks: ['php', 'bash'] },
    });
    return { calls, updates, result };
  }

  it.each([
    ['mysql', 'pdo_mysql'],
    ['mariadb', 'pdo_mysql'],
    ['postgres', 'pdo_pgsql'],
    ['sqlite', 'pdo_sqlite'],
  ])('requires the exact PDO module for %s when PHP is selected', async (kind, driver) => {
    const missing = verify(kind, `PDO\n${driver}_extra\n`);
    await expect(missing.result).rejects.toThrow(driver);
    await expect(missing.result).rejects.toThrow(
      /Retry on Generate Dockerfile \(02\): it adds the driver to a generated apt install line/,
    );
    await expect(missing.result).rejects.not.toThrow('Could not verify');
    expect(missing.calls).toEqual([
      ['php', '--version'],
      ['php', '-m'],
      ['bash', '-c', 'echo ok'],
    ]);
    expect(missing.updates).toEqual([]);

    const present = verify(kind, `[PHP Modules]\r\nPDO\r\n${driver.toUpperCase()}\r\n`);
    await expect(present.result).resolves.toMatchObject({
      failed: 0,
      reports: [
        { cmd: ['php', '--version'] },
        { cmd: ['php', '-m'], exitCode: 0, passed: true },
        { id: 'bash' },
      ],
    });
  });

  it.each([
    { exitCode: 1, stderr: 'listing failed', timedOut: false },
    { exitCode: null, stderr: 'partial listing', timedOut: true, error: 'deadline' },
  ])(
    'fails after the remaining checks even if a failed listing printed the driver: %j',
    async (failure) => {
      const { result, updates, calls } = verify('sqlite', 'pdo_sqlite', {
        listingResult: {
          ...failure,
          stderr: 'discarded prefix' + 'x'.repeat(2100) + failure.stderr,
        },
      });
      await expect(result).rejects.toThrow('pdo_sqlite');
      const error = await result.catch((err: Error) => err);
      expect(error).toMatchObject({
        message: expect.stringContaining(
          `php -m (exit ${failure.exitCode}, timedOut=${failure.timedOut}`,
        ),
      });
      if ('error' in failure && failure.error) {
        await expect(result).rejects.toThrow(`error=${failure.error}`);
      }
      await expect(result).rejects.toThrow(failure.stderr);
      await expect(result).rejects.not.toThrow('discarded prefix');
      expect(serializeError(error)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
      expect(calls.at(-1)).toEqual(['bash', '-c', 'echo ok']);
      expect(updates).toEqual([]);
    },
  );

  it('caps the additional failures across smoke and composed reports', () => {
    expect(MAX_OTHER_CHECK_FAILURES).toBe(10);
    const smoke = { id: 'node', label: 'Node.js', passed: false, exitCode: null, timedOut: true };
    const lsp = { server: 'gopls', passed: false, skipped: true };
    expect(
      otherCheckFailures([
        { ...smoke, id: 'php-modules' },
        { ...smoke, passed: true },
      ]),
    ).toBe('');
    const summary = otherCheckFailures([smoke, lsp, { ...lsp, server: 'vtsls' }], 1);
    expect(summary).toContain('Node.js (exit null, timedOut=true)');
    expect(summary).toContain('and 2 more');
    expect(summary).not.toMatch(/gopls|vtsls/);
  });

  it('names a failing Node check after the missing driver diagnosis', async () => {
    const { ctx } = makeStubCtx();
    const step = createVerifyEnvironmentStep(
      fakeDockerRunner({
        run: async ({ cmd }) => ({
          exitCode: cmd[0] === 'node' ? 17 : 0,
          stdout: '',
          stderr: cmd[0] === 'node' ? 'private output' : '',
          timedOut: false,
          durationMs: 1,
        }),
      }),
    );
    const checks = buildSmokeChecks({ runtimes: ['node', 'php'], database: { kind: 'sqlite' } });
    const result = step.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: { envTemplateId, imageRef: 'image', checks },
      formValues: { selectedChecks: checks.map((c) => c.id) },
    });
    await expect(result).rejects.toThrow(
      /^Required PHP module pdo_sqlite is missing[\s\S]*Node\.js \(exit 17, timedOut=false\)/,
    );
    await expect(result).rejects.not.toThrow(/private output|Shell|PHP module pdo_sqlite \(exit/);
  });

  it('fails a declared database when PHP itself is absent', async () => {
    const { result, calls } = verify('mysql', '', {
      listingResult: { exitCode: 127 },
      versionExit: 127,
    });
    await expect(result).rejects.toThrow('Could not verify required PHP module pdo_mysql');
    await expect(result).rejects.toThrow('php<version>-cli');
    await expect(result).rejects.toThrow('retry Verify environment (04)');
    expect(calls).toEqual([
      ['php', '--version'],
      ['php', '-m'],
      ['bash', '-c', 'echo ok'],
    ]);
  });

  it('checks the current template driver for a parked PHP check without a module', async () => {
    const { calls, result, updates } = verify('none', 'PDO', {
      declaredDeps: { runtimes: ['php'], database: { kind: 'mysql' } },
    });
    await expect(result).rejects.toThrow('Required PHP module pdo_mysql is missing');
    expect(calls).toContainEqual(['php', '-m']);
    expect(updates).toEqual([]);
  });

  it('leaves a parked PHP check without a module alone for DDEV', async () => {
    const { calls, result } = verify('none', '', {
      declaredDeps: { containerTool: 'ddev', database: { kind: 'mysql' } },
    });
    await expect(result).resolves.toMatchObject({ failed: 0 });
    expect(calls).not.toContainEqual(['php', '-m']);
  });

  it('keeps the detected module when the template declares a different driver', async () => {
    const { result } = verify('sqlite', 'pdo_sqlite', {
      declaredDeps: { database: { kind: 'mysql' } },
    });
    await expect(result).resolves.toMatchObject({ failed: 0 });
  });

  it('needs only the PHP version when no database is declared', async () => {
    const { calls, result } = verify('none', '');
    await expect(result).resolves.toMatchObject({ failed: 0 });
    expect(calls).toEqual([
      ['php', '--version'],
      ['bash', '-c', 'echo ok'],
    ]);
  });
});

describe('createVerifyEnvironmentStep.apply', () => {
  it('runs each selected check and splits into passed and failed', async () => {
    const calls: string[] = [];
    const stubRunner = fakeDockerRunner({
      build: async () => {
        throw new Error('no');
      },
      run: async (opts) => {
        calls.push(opts.cmd[0] ?? '');
        const first = opts.cmd[0] ?? '';
        const pass = first === 'node';
        return {
          exitCode: pass ? 0 : 1,
          stdout: pass ? 'v22.0.0' : '',
          stderr: pass ? '' : 'command not found',
          durationMs: 10,
          timedOut: false,
        };
      },
    });
    const step = createVerifyEnvironmentStep(stubRunner);
    const { ctx } = makeStubCtx();
    const checks: SmokeCheck[] = [
      { id: 'node', label: 'Node', cmd: ['node', '--version'] },
      { id: 'php', label: 'PHP', cmd: ['php', '--version'] },
    ];
    const result = await step.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: {
        envTemplateId,
        imageRef: 'haive-env-foo:latest',
        checks,
      },
      formValues: { selectedChecks: ['node', 'php'] },
    });
    expect(calls).toEqual(['node', 'php']);
    expect(result.passed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.reports).toHaveLength(2);
    expect(result.reports[0]!.passed).toBe(true);
    expect(result.reports[1]!.passed).toBe(false);
  });

  it('opts into auto-submit so Auto-continue runs every check unattended', () => {
    const inert = fakeDockerRunner({
      build: async () => {
        throw new Error('no');
      },
      run: async () => {
        throw new Error('no');
      },
    });
    const step = createVerifyEnvironmentStep(inert);
    expect(step.metadata.autoSubmitDefaults).toBe(true);
    const { ctx } = makeStubCtx();
    const form = step.form!(ctx, {
      envTemplateId: 'e',
      imageRef: 'img:latest',
      checks: [
        { id: 'node', label: 'Node', cmd: ['node', '--version'] },
        { id: 'bash', label: 'Shell', cmd: ['bash', '-c', 'echo ok'] },
      ],
    });
    const ms = form!.fields.find((f) => f.id === 'selectedChecks');
    // every check ticked by default → the runner auto-submits all of them
    expect(ms && 'defaults' in ms ? ms.defaults : undefined).toEqual(['node', 'bash']);
  });

  it('skips checks that are not in selectedChecks', async () => {
    const calls: string[] = [];
    const stubRunner = fakeDockerRunner({
      build: async () => {
        throw new Error('no');
      },
      run: async (opts) => {
        calls.push(opts.cmd[0] ?? '');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      },
    });
    const step = createVerifyEnvironmentStep(stubRunner);
    const { ctx } = makeStubCtx();
    const checks: SmokeCheck[] = [
      { id: 'node', label: 'Node', cmd: ['node', '--version'] },
      { id: 'php', label: 'PHP', cmd: ['php', '--version'] },
      { id: 'bash', label: 'Shell', cmd: ['bash', '-c', 'echo ok'] },
    ];
    const result = await step.apply(ctx, {
      iteration: 0,
      previousIterations: [],
      detected: {
        envTemplateId: 'env-10',
        imageRef: 'haive-env-foo:latest',
        checks,
      },
      formValues: { selectedChecks: ['node', 'bash'] },
    });
    expect(calls).toEqual(['node', 'bash']);
    expect(result.reports).toHaveLength(2);
    expect(result.passed).toBe(2);
    expect(result.failed).toBe(0);
  });
});
