import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { configService, CONFIG_KEYS } from '@haive/shared';
import {
  cp,
  mkdtemp,
  mkdir,
  link,
  readFile,
  rename,
  symlink,
  writeFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import type { StepContext } from '../../step-definition.js';

await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  process.env.HOST_REPO_ROOT = tmpdir();
  process.env.REPO_STORAGE_ROOT = tmpdir();
});
const dockerBoundary = vi.hoisted(() => ({
  calls: [] as { args: string[]; env: NodeJS.ProcessEnv }[],
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  spawn: (_command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
      pid: undefined,
    });
    dockerBoundary.calls.push({ args, env: options.env ?? {} });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  },
}));
const appendStepWarning = vi.fn();
const resolveInvocationWorkerTree = vi.fn();
const resolveDdevWorkspace = vi.fn();
const loadConfiguredLspLanguages = vi.fn();
const runInSandbox = vi.fn();
const resolveInvocationRepoMount = vi.fn();
const haiveDataBoundary = vi.fn();
const worktreesBoundary = vi.fn();
const providerImage = vi.fn();
const imageRunsRtkHook = vi.fn();
const resolveAuthMounts = vi.fn();
const resolveSecretMasks = vi.fn().mockResolvedValue([]);

vi.mock('../../../sandbox/sandbox-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/sandbox-runner.js')>()),
  runInSandbox: (...args: unknown[]) => runInSandbox(...args),
}));
vi.mock('../../../queues/cli-exec-queue.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../queues/cli-exec-queue.js')>();
  return {
    ...actual,
    loadProviderRuntimeConfig: async (
      ...args: Parameters<typeof actual.loadProviderRuntimeConfig>
    ) => {
      const runtime = await actual.loadProviderRuntimeConfig(...args);
      return { ...runtime, sandboxImage: providerImage() ?? runtime.sandboxImage };
    },
    resolveAuthMounts: (...args: unknown[]) => resolveAuthMounts(...args),
    resolveSandboxImageTag: async () => null,
    resolveInvocationRepoMount: (...args: unknown[]) => resolveInvocationRepoMount(...args),
  };
});
vi.mock('../../../queues/cli-exec/images.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../queues/cli-exec/images.js')>()),
  resolveSandboxImageTag: async () => null,
}));
vi.mock('../../../sandbox/task-auth-volume.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/task-auth-volume.js')>()),
  imageRunsRtkHook: (...args: unknown[]) => imageRunsRtkHook(...args),
}));
vi.mock('../../../queues/cli-exec/secret-mask.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../queues/cli-exec/secret-mask.js')>()),
  resolveSecretMasks: (...args: unknown[]) => resolveSecretMasks(...args),
}));
vi.mock('../../../queues/cli-exec/gitfile-mask.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../queues/cli-exec/gitfile-mask.js')>()),
  repoGitDataBoundary: async (_mount: unknown, { hasWorktree }: { hasWorktree: boolean }) => ({
    mounts: [],
    masks: hasWorktree ? [{ containerPath: '/haive/workdir/.git', content: '' }] : [],
  }),
}));
vi.mock('../../../queues/cli-exec/haive-data-boundary.js', () => ({
  haiveDataBoundary: (...args: unknown[]) => haiveDataBoundary(...args),
}));
vi.mock('../../../queues/cli-exec/worktrees-boundary.js', () => ({
  worktreesBoundary: (...args: unknown[]) => worktreesBoundary(...args),
}));

vi.mock('../../step-ownership.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../step-ownership.js')>()),
  appendStepWarning: (...args: unknown[]) => appendStepWarning(...args),
}));
vi.mock('../../../repo/worktree-git-boundary.js', async (original) => ({
  ...(await original<typeof import('../../../repo/worktree-git-boundary.js')>()),
  resolveInvocationWorkerTree: (...args: unknown[]) => resolveInvocationWorkerTree(...args),
}));
vi.mock('./_task-meta.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_task-meta.js')>()),
  resolveDdevWorkspace: (...args: unknown[]) => resolveDdevWorkspace(...args),
}));
vi.mock('../../../lsp/configured-lsp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lsp/configured-lsp.js')>()),
  loadConfiguredLspLanguages: (...args: unknown[]) => loadConfiguredLspLanguages(...args),
}));

const { installPluginsStep } = await import('./01b-install-plugins.js');
type Ctx = StepContext;

const REPO = '/var/lib/haive/repos/u/r';
const TREE_REL = '.claude/plugins/drupal-php-lsp';
const MARKETPLACE_JSON = `${TREE_REL}/.claude-plugin/marketplace.json`;
const PLUGIN_JSON = `${TREE_REL}/.claude-plugin/drupal-php-lsp/.claude-plugin/plugin.json`;

function ctx(name = 'claude-code', label = 'Claude Code'): Ctx {
  return {
    db: {
      query: {
        tasks: { findFirst: async () => ({ envTemplateId: null }) },
        cliProviders: {
          findFirst: async () => ({ name, label, wrapperPath: null, executablePath: null }),
        },
      },
    },
    taskId: 'task-1',
    taskStepId: 'step-1',
    cliProviderId: 'provider-1',
    repoPath: REPO,
    logger: { warn: vi.fn(), info: vi.fn() },
    emitProgress: vi.fn(),
  } as unknown as Ctx;
}

let template: string;
beforeAll(async () => {
  const { DRUPAL_LSP_FILES } = await import('../onboarding/07-generate-files.js');
  template = await mkdtemp(join(tmpdir(), 'php-lsp-template-'));
  for (const { rel, content } of DRUPAL_LSP_FILES) {
    await mkdir(dirname(join(template, rel)), { recursive: true });
    // Step 07 writes a final newline after each rendered JSON document.
    await writeFile(join(template, rel), content + '\n');
  }
});
afterAll(() => rm(template, { recursive: true, force: true }));

beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  providerImage.mockReset();
  providerImage.mockReturnValue(null);
  imageRunsRtkHook.mockReset();
  imageRunsRtkHook.mockResolvedValue(false);
  resolveAuthMounts.mockReset();
  resolveAuthMounts.mockResolvedValue([]);
  resolveInvocationRepoMount.mockReset();
  resolveInvocationRepoMount.mockResolvedValue({
    repoMount: null,
    hasWorktree: false,
    hasRepo: false,
  });
  haiveDataBoundary.mockReset();
  haiveDataBoundary.mockResolvedValue([]);
  worktreesBoundary.mockReset();
  worktreesBoundary.mockResolvedValue([]);
  resolveInvocationWorkerTree.mockReset();
  resolveDdevWorkspace.mockReset();
  loadConfiguredLspLanguages.mockReset();
  resolveDdevWorkspace.mockResolvedValue({ workspace: template });
});

describe('01b-install-plugins detect: the local drupal-php-lsp tree', () => {
  it('registers the local marketplace when PHP LSP is configured and the tree is there', async () => {
    loadConfiguredLspLanguages.mockResolvedValue(['php-extended']);

    const detected = await installPluginsStep.detect!(ctx());

    expect(detected.drupalLspPath).toBe(`/haive/workdir/${TREE_REL}`);
    expect(detected.commands).toHaveLength(2);
    expect(detected.skip).toBe(false);
  });

  it('skips instead of registering a path the sandbox cannot see', async () => {
    loadConfiguredLspLanguages.mockResolvedValue(['php-extended']);
    resolveDdevWorkspace.mockResolvedValue({ workspace: join(template, 'absent') });

    const detected = await installPluginsStep.detect!(ctx());

    expect(detected.drupalLspWarning).toBeUndefined();
    expect(detected.drupalLspPath).toBeNull();
    expect(detected.commands).toEqual([]);
    expect(detected.skip).toBe(true);
    expect(detected.skipReason).toContain(TREE_REL);
  });

  it('keeps the marketplace plugins for the other languages when the tree is missing', async () => {
    loadConfiguredLspLanguages.mockResolvedValue(['php-extended', 'typescript']);
    resolveDdevWorkspace.mockResolvedValue({ workspace: join(template, 'absent') });

    const detected = await installPluginsStep.detect!(ctx());

    expect(detected.skip).toBe(false);
    expect(detected.commands.length).toBeGreaterThan(0);
    for (const command of detected.commands) {
      expect(`${command.description} ${command.args.join(' ')}`).not.toContain('drupal');
    }
  });

  it('treats a task with no workspace as having no tree', async () => {
    loadConfiguredLspLanguages.mockResolvedValue(['php-extended']);
    resolveDdevWorkspace.mockResolvedValue(null);

    const detected = await installPluginsStep.detect!(ctx());

    expect(detected.drupalLspPath).toBeNull();
    expect(detected.skip).toBe(true);
  });

  it('does not look for the tree when PHP LSP is not configured', async () => {
    loadConfiguredLspLanguages.mockResolvedValue(['typescript']);

    const detected = await installPluginsStep.detect!(ctx());

    expect(resolveDdevWorkspace).not.toHaveBeenCalled();
    expect(detected.drupalLspPath).toBeNull();
    expect(detected.skip).toBe(false);
  });
});

describe('01b-install-plugins: local PHP LSP', () => {
  const warning =
    `The PHP LSP plugin in ${TREE_REL} differs from Haive's template. ` +
    'Delete that directory, restore it from git history (the copy onboarding committed), then commit. ' +
    'Until then, Grok runs without PHP LSP.';
  const remote = [
    ['plugin', 'marketplace', 'add', 'Piebald-AI/claude-code-lsps'],
    ['plugin', 'install', 'vtsls@claude-code-lsps', '--trust'],
  ];
  const local = [
    ['plugin', 'marketplace', 'add', '/haive/workdir/' + TREE_REL],
    ['plugin', 'install', 'drupal-php-lsp@drupal-php-lsp', '--trust'],
  ];
  let root: string;
  let workspace: string;
  let c: Ctx;

  beforeEach(async () => {
    appendStepWarning.mockClear();
    root = await mkdtemp(join(tmpdir(), 'php-lsp-'));
    const repoSubpath = basename(root) + '/repo/.haive/worktrees/feature-x';
    workspace = join(tmpdir(), repoSubpath);
    await cp(template, workspace, { recursive: true });
    c = ctx('grok', 'Grok');
    c.repoPath = join(root, 'repo');
    resolveDdevWorkspace.mockResolvedValue({ workspace, repoSubpath });
    resolveInvocationRepoMount.mockResolvedValue({
      repoMount: { source: 'haive_repos', target: '/haive/workdir', subpath: repoSubpath },
      hasWorktree: true,
      hasRepo: true,
    });
    resolveInvocationWorkerTree.mockResolvedValue(workspace);
    loadConfiguredLspLanguages.mockResolvedValue(['php', 'typescript']);
    runInSandbox.mockReset().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const apply = (detected: Parameters<typeof installPluginsStep.apply>[1]['detected']) =>
    installPluginsStep.apply(c, { detected, formValues: {}, iteration: 0, previousIterations: [] });
  const commands = () => runInSandbox.mock.calls.map(([spec]) => spec.args);

  it('T994 applies Grok compatibility defaults to every marketplace and install spawn', async () => {
    await apply(await installPluginsStep.detect!(c));
    expect(runInSandbox).toHaveBeenCalledTimes(4);
    for (const [spec] of runInSandbox.mock.calls) {
      expect(spec.env).toEqual({
        GROK_CLAUDE_HOOKS_ENABLED: '0',
        GROK_CURSOR_MCPS_ENABLED: '0',
        GROK_CURSOR_HOOKS_ENABLED: '0',
      });
    }
  });

  it('uses the isolated Git marker on every unprotected Grok plugin command', async () => {
    await writeFile(join(workspace, '.git'), 'gitdir: /host/metadata');
    await apply(await installPluginsStep.detect!(c));
    expect(runInSandbox).toHaveBeenCalledTimes(4);
    for (const [spec, options] of runInSandbox.mock.calls) {
      expect(spec.extraFiles).toContainEqual({
        containerPath: '/haive/workdir/.git',
        content: 'gitdir: /haive/grok-policy/gitdir\n',
      });
      expect(options.extraMounts).toContainEqual({
        source: '',
        target: '/haive/grok-policy/gitdir',
        readOnly: true,
        tmpfs: true,
      });
    }
  });

  it('installs the generated tree with --trust', async () => {
    const out = await apply(await installPluginsStep.detect!(c));
    expect(commands()).toEqual([...remote, ...local]);
    expect(out.missingDrupalLsp).toBeNull();
    expect(out.drupalLspWarning).toBeUndefined();
    expect(appendStepWarning).not.toHaveBeenCalled();
  });

  async function changeByte() {
    const file = join(workspace, PLUGIN_JSON);
    const bytes = await readFile(file);
    bytes[1] = 32;
    await writeFile(file, bytes);
  }

  it.each([
    ['one changed byte', changeByte],
    ['an extra file', () => writeFile(join(workspace, dirname(PLUGIN_JSON), 'extra'), '')],
    ['an empty directory', () => mkdir(join(workspace, TREE_REL, 'extra'))],
    [
      'a file link',
      async () => {
        await rm(join(workspace, PLUGIN_JSON));
        await symlink(join(template, PLUGIN_JSON), join(workspace, PLUGIN_JSON));
      },
    ],
    ['a hard link', () => link(join(workspace, PLUGIN_JSON), join(root, 'other'))],
    ['a missing file', () => rm(join(workspace, MARKETPLACE_JSON))],
    ['an oversized file', () => writeFile(join(workspace, PLUGIN_JSON), ' ', { flag: 'a' })],
    [
      'a directory replacing a file',
      async () => {
        await rm(join(workspace, PLUGIN_JSON));
        await mkdir(join(workspace, PLUGIN_JSON));
      },
    ],
    [
      'a linked ancestor of the worktree',
      async () => {
        const parent = join(c.repoPath, '.haive');
        await rename(parent, join(root, 'original'));
        await symlink(join(root, 'original'), parent);
      },
    ],
  ] as const)('warns in the form and keeps only remote installs for %s', async (_, change) => {
    await change();
    const detected = await installPluginsStep.detect!(c);
    const out = await apply(detected);
    expect(commands()).toEqual(remote);
    expect(out).toMatchObject({
      skipped: false,
      missingDrupalLsp: TREE_REL,
      drupalLspWarning: warning,
    });
    expect(installPluginsStep.form!(c, detected)?.description).toContain(warning);
    expect(appendStepWarning).toHaveBeenCalledExactlyOnceWith(c.db, c.taskStepId, warning);
  });

  it.each(['partial', 'empty'])(
    'warns when the Claude Code plugin directory is %s',
    async (kind) => {
      loadConfiguredLspLanguages.mockResolvedValue(['php-extended']);
      await rm(join(workspace, kind === 'partial' ? PLUGIN_JSON : TREE_REL + '/.claude-plugin'), {
        recursive: true,
      });
      const detected = await installPluginsStep.detect!(ctx());
      expect(detected.drupalLspPath).toBeNull();
      expect(detected.commands).toEqual([]);
      expect(detected.skip).toBe(true);
      expect(detected.skipReason).toBe(warning.replace('Grok', 'Claude Code'));
    },
  );

  describe.each([
    ['claude-code', 'Claude Code', 1],
    ['claude-code', 'Claude Code', 2],
    ['zai', 'Z.AI', 1],
    ['ollama', 'Ollama', 1],
    ['muse', 'Muse Spark', 1],
    ['openrouter', 'OpenRouter', 1],
  ] as const)('%s (%s), contract %i', (name, label, contract) => {
    const expectedWarning = warning.replace('Grok', label);
    const remoteCommands = [remote[0], ['plugin', 'install', 'vtsls@claude-code-lsps']];
    const localCommands = [
      local[0],
      ['plugin', 'install', 'drupal-php-lsp@drupal-lsp-marketplace'],
    ];

    beforeEach(() => {
      c = { ...ctx(name, label), repoPath: c.repoPath };
      Object.assign(c.db.query, {
        tasks: { findFirst: async () => ({ envTemplateId: 'env', repositoryId: 'repo' }) },
        repositories: { findFirst: async () => ({ storagePath: c.repoPath }) },
        envTemplates: {
          findFirst: async () => ({
            declaredDeps: {
              lspInstallContractVersion: contract,
              lspServers: ['intelephense', 'vtsls'],
            },
          }),
        },
      });
    });

    it('installs the generated tree and binds composed evidence to its files', async () => {
      const out = await apply(await installPluginsStep.detect!(c));
      expect(commands()).toEqual([...remoteCommands, ...localCommands]);
      expect(out.missingDrupalLsp).toBeNull();
      expect(out.drupalLspWarning).toBeUndefined();
      expect(appendStepWarning).not.toHaveBeenCalled();
      if (contract === 2) expect(out.composedLspFilesHash).toMatch(/^[a-f0-9]{64}$/);
      else expect(out.composedLspFilesHash).toBeUndefined();
    });

    it.each([
      ['one changed byte', changeByte],
      ['an extra file', () => writeFile(join(workspace, dirname(PLUGIN_JSON), 'extra'), '')],
    ] as const)('skips both local commands for %s after detection', async (_, change) => {
      const detected = await installPluginsStep.detect!(c);
      expect(detected.drupalLspPath).toBeTruthy();
      await change();
      const out = await apply(detected);
      expect(commands()).toEqual(remoteCommands);
      expect(out).toMatchObject({
        skipped: false,
        missingDrupalLsp: TREE_REL,
        drupalLspWarning: expectedWarning,
      });
      expect(out.composedLspFilesHash).toBeUndefined();
      expect(appendStepWarning).toHaveBeenCalledExactlyOnceWith(
        c.db,
        c.taskStepId,
        expectedWarning,
      );
    });

    it('shows the same warning in the form and records it once', async () => {
      await changeByte();
      const detected = await installPluginsStep.detect!(c);
      expect(installPluginsStep.form!(c, detected)?.description).toContain(expectedWarning);
      const out = await apply(detected);
      expect(commands()).toEqual(remoteCommands);
      expect(out.drupalLspWarning).toBe(expectedWarning);
      expect(appendStepWarning).toHaveBeenCalledExactlyOnceWith(
        c.db,
        c.taskStepId,
        expectedWarning,
      );
    });
  });

  it('checks again after the form was shown', async () => {
    const detected = await installPluginsStep.detect!(c);
    expect(detected.commands.map((cmd) => cmd.args)).toEqual([...remote, ...local]);
    await changeByte();
    const out = await apply(detected);
    expect(commands()).toEqual(remote);
    expect(out).toMatchObject({ missingDrupalLsp: TREE_REL, drupalLspWarning: warning });
    expect(c.emitProgress).toHaveBeenCalledWith(warning);
    expect(appendStepWarning).toHaveBeenCalledExactlyOnceWith(c.db, c.taskStepId, warning);
  });

  it('checks the mounted worktree when it differs from the one seen at detect', async () => {
    await cp(template, c.repoPath, { recursive: true });
    const detected = await installPluginsStep.detect!(c);
    expect(detected.drupalLspPath).toBeTruthy();
    const subpath = basename(root) + '/repo/.haive/worktrees/feature-y';
    const mounted = join(tmpdir(), subpath);
    await cp(template, mounted, { recursive: true });
    await mkdir(join(mounted, TREE_REL, 'extra'));
    resolveInvocationRepoMount.mockResolvedValue({
      repoMount: { source: 'haive_repos', target: '/haive/workdir', subpath },
      hasWorktree: true,
      hasRepo: true,
    });

    const out = await apply(detected);
    expect(commands()).toEqual(remote);
    expect(out).toMatchObject({ missingDrupalLsp: TREE_REL, drupalLspWarning: warning });
    expect(appendStepWarning).toHaveBeenCalledExactlyOnceWith(c.db, c.taskStepId, warning);
  });

  it('skips the local plugin without a mount even when the repository root matches', async () => {
    await cp(template, c.repoPath, { recursive: true });
    const detected = await installPluginsStep.detect!(c);
    expect(detected.drupalLspPath).toBeTruthy();
    resolveInvocationRepoMount.mockResolvedValue({
      repoMount: null,
      hasWorktree: false,
      hasRepo: false,
    });

    const out = await apply(detected);
    expect(commands()).toEqual(remote);
    expect(out).toMatchObject({ missingDrupalLsp: TREE_REL, drupalLspWarning: warning });
    expect(appendStepWarning).toHaveBeenCalledExactlyOnceWith(c.db, c.taskStepId, warning);
  });

  it('checks again after remote installs and before adding the local marketplace', async () => {
    const detected = await installPluginsStep.detect!(c);
    runInSandbox.mockImplementationOnce(async () => {
      await changeByte();
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const out = await apply(detected);
    expect(commands()).toEqual(remote);
    expect(out).toHaveProperty('drupalLspWarning', warning);
  });

  it('rechecks the copy before the trusted install itself', async () => {
    loadConfiguredLspLanguages.mockResolvedValue(['php']);
    const detected = await installPluginsStep.detect!(c);
    runInSandbox.mockImplementationOnce(async () => {
      await changeByte();
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const out = await apply(detected);
    expect(commands()).toEqual([local[0]]);
    expect(out).toHaveProperty('drupalLspWarning', warning);
  });

  it('keeps the existing missing-tree message when the whole directory is absent', async () => {
    await rm(join(workspace, TREE_REL), { recursive: true });
    const detected = await installPluginsStep.detect!(c);
    const out = await apply(detected);
    expect(commands()).toEqual(remote);
    expect(out.missingDrupalLsp).toBe(TREE_REL);
    expect(installPluginsStep.form!(c, detected)?.description).toContain('missing or incomplete');
    expect(out.drupalLspWarning).toBeUndefined();
    expect(appendStepWarning).not.toHaveBeenCalled();
  });

  it('records the warning even when PHP was the only language', async () => {
    loadConfiguredLspLanguages.mockResolvedValue(['php-extended']);
    await changeByte();
    const out = await apply(await installPluginsStep.detect!(c));
    expect(commands()).toEqual([]);
    expect(out).toMatchObject({ skipped: true, skipReason: warning, drupalLspWarning: warning });
    expect(appendStepWarning).toHaveBeenCalledExactlyOnceWith(c.db, c.taskStepId, warning);
  });
});

describe('01b-install-plugins apply: what the step records', () => {
  type ApplyArgs = Parameters<typeof installPluginsStep.apply>[1];

  function detectedWith(missingDrupalLsp: string | null): ApplyArgs {
    return {
      detected: {
        providerName: 'claude-code',
        providerSupportsPlugins: true,
        lspLanguages: ['php-extended', 'typescript'],
        drupalLspPath: null,
        missingDrupalLsp,
        commands: [
          {
            description: 'Add marketplace',
            command: 'claude',
            args: ['plugin', 'marketplace', 'add', 'x'],
          },
        ],
        skip: false,
        skipReason: null,
      },
    } as unknown as ApplyArgs;
  }

  const remote = 'https://owner:fixture-password@example.test/plugin?token=fixture-secret';
  const display = 'https://example.test/plugin';

  it('redacts plugin output before taking either stored tail', async () => {
    const stdout = 'installed ' + remote + '\nghp_' + 'x'.repeat(36);
    const stderr = 'warning ' + remote + ' ' + 'x'.repeat(960);
    runInSandbox.mockReset().mockResolvedValue({ exitCode: 0, stdout, stderr });
    const output = await installPluginsStep.apply(ctx(), detectedWith(null));
    expect(output).toMatchObject({
      executed: [
        {
          stdoutTail: 'installed ' + display + '\ncontent withheld by secret policy.',
          stderrTail: 'warning ' + display + ' ' + 'x'.repeat(960),
        },
      ],
    });
  });

  it.each(['stdout', 'stderr'])(
    'redacts plugin failures on %s and logs only metadata',
    async (stream) => {
      const c = ctx();
      runInSandbox.mockReset().mockResolvedValue({
        exitCode: 1,
        stdout: '',
        stderr: '',
        [stream]: 'failed ' + remote,
      });
      await expect(installPluginsStep.apply(c, detectedWith(null))).rejects.toThrow(
        'Plugin install failed (Add marketplace): exit 1. failed ' + display,
      );
      expect(c.logger.warn).toHaveBeenCalledExactlyOnceWith(
        { taskId: c.taskId, taskStepId: c.taskStepId, exitCode: 1 },
        'plugin install command failed',
      );
    },
  );

  it.each([true, false])(
    'protects every direct plugin command at dispatch, enabled=%s',
    async (enabled) => {
      const root = await mkdtemp(join(tmpdir(), 'haive-plugin-settings-'));
      try {
        await mkdir(join(root, '.claude'));
        await writeFile(join(root, '.claude/settings.json'), 'marker');
        vi.mocked(configService.getBoolean).mockImplementation(
          async (key) => key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION && enabled,
        );
        resolveInvocationRepoMount.mockResolvedValue({
          repoMount: { source: root, target: '/haive/workdir' },
          hasWorktree: false,
          hasRepo: false,
        });
        runInSandbox.mockReset();
        runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
        const args = detectedWith(null);
        args.detected.commands.push({
          description: 'Install plugin',
          command: 'claude',
          args: ['plugin', 'install', 'x'],
        });
        await installPluginsStep.apply(ctx(), args);
        expect(runInSandbox).toHaveBeenCalledTimes(2);
        runInSandbox.mock.calls.forEach(([spec], i) => {
          expect(spec.args).toEqual([
            ...(enabled
              ? [
                  '--setting-sources',
                  'user,project',
                  '--settings',
                  '/haive/claude-policy/settings.json',
                ]
              : []),
            ...args.detected.commands[i]!.args,
          ]);
          expect(spec.extraFiles ?? []).toHaveLength(enabled ? 2 : 0);
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('rechecks Grok masks before each marketplace and trusted install command', async () => {
    const root = await mkdtemp(join(tmpdir(), 'grok-plugin-settings-'));
    try {
      const nested = { containerPath: '/haive/workdir/.grok/plugins/example/.env', content: '' };
      const outside = { containerPath: '/haive/workdir/.env', content: '' };
      resolveSecretMasks.mockResolvedValueOnce([nested, outside]);
      await mkdir(join(root, '.grok/plugins'), { recursive: true });
      await writeFile(join(root, '.mcp.json'), 'marker');
      vi.mocked(configService.getBoolean).mockImplementation(
        async (key) => key === 'config:sandbox:grokProjectSettingsProtection',
      );
      resolveInvocationRepoMount.mockResolvedValue({
        repoMount: { source: root, target: '/haive/workdir' },
        hasWorktree: false,
        hasRepo: false,
      });
      const c = ctx();
      c.db = {
        query: {
          ...c.db.query,
          cliProviders: {
            findFirst: async () => ({
              name: 'grok',
              envVars: { GROK_CURSOR_MCPS_ENABLED: '1', KEEP: 'yes' },
            }),
          },
        },
      } as never;
      const args = detectedWith(null);
      args.detected.providerName = 'grok';
      args.detected.commands[0]!.command = 'custom-grok';
      args.detected.commands.push({
        description: 'Install plugin',
        command: 'custom-grok',
        args: ['plugin', 'install', 'x', '--trust'],
      });
      runInSandbox.mockReset().mockImplementation(async () => {
        await writeFile(join(root, '.grok/config.toml'), 'marker');
        return { exitCode: 0, stdout: '', stderr: '' };
      });
      await installPluginsStep.apply(c, args);
      expect(runInSandbox).toHaveBeenCalledTimes(2);
      runInSandbox.mock.calls.forEach(([spec, options], i) => {
        expect(spec.args).toEqual(args.detected.commands[i]!.args);
        expect(spec.env).toMatchObject({
          GROK_CLAUDE_HOOKS_ENABLED: '0',
          GROK_CURSOR_MCPS_ENABLED: '1',
          GROK_CURSOR_HOOKS_ENABLED: '0',
          KEEP: 'yes',
        });
        expect(spec.extraFiles).not.toContainEqual(nested);
        expect(spec.extraFiles).toContainEqual(outside);
        expect(spec.extraFiles).toContainEqual({
          containerPath: '/haive/workdir/.mcp.json',
          content: '{}\n',
        });
        expect(spec.extraFiles).toHaveLength(i + 2);
        expect(options.extraMounts).toContainEqual({
          source: '',
          target: '/haive/workdir/.grok/plugins',
          tmpfs: true,
          readOnly: true,
        });
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("asks the RTK guard about the provider's own image", async () => {
    const root = await mkdtemp(join(tmpdir(), 'haive-plugin-image-'));
    try {
      providerImage.mockReturnValue('haive-test:provider');
      vi.mocked(configService.getBoolean).mockImplementation(
        async (key) => key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
      );
      const c = ctx();
      c.db = {
        query: {
          ...c.db.query,
          tasks: {
            findFirst: async () => ({
              userId: 'owner',
              repositoryId: 'repo',
              envTemplateId: null,
            }),
          },
          repositories: {
            findFirst: async () => ({ userId: 'owner', rtkEnabled: true, storagePath: root }),
          },
        },
      } as never;
      resolveInvocationRepoMount.mockResolvedValue({
        repoMount: { source: root, target: '/haive/workdir' },
        hasWorktree: false,
        hasRepo: false,
      });
      runInSandbox.mockReset();
      runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

      await installPluginsStep.apply(c, detectedWith(null));

      expect(imageRunsRtkHook).toHaveBeenCalledWith('haive-test:provider', 'claude');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('restores consent at the direct 01b seam and re-captures every plugin command', async () => {
    const { captureProjectTooling, toolingFingerprint, CLAUDE_LOADER_CONTRACT } =
      await import('@haive/shared/project-tooling');
    const { defaultDockerRunner } = await import('../../../sandbox/docker-runner.js');
    const root = await mkdtemp(join(tmpdir(), 'plugin-consent-'));
    try {
      const owner = randomUUID(),
        repoId = randomUUID(),
        key = randomBytes(32).toString('hex');
      vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(key);
      vi.mocked(configService.getBoolean).mockImplementation(
        async (k) => k === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION,
      );
      vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
        exists: true,
        imageId: 'sha256:' + randomBytes(32).toString('hex'),
        environmentNames: [],
      });
      await mkdir(join(root, '.claude'));
      const file = join(root, '.claude/settings.json');
      const source = JSON.stringify({
        env: { PLUGIN_PROVIDER_LAUNCH: randomBytes(12).toString('hex') },
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo approved' }] }] },
      });
      await writeFile(file, source);
      const binding = {
        ownerId: owner,
        repositoryId: repoId,
        family: 'claude' as const,
        cwdRel: '.',
        loaderContract: CLAUDE_LOADER_CONTRACT,
      };
      const row = {
        userId: owner,
        rtkEnabled: false,
        storagePath: root,
        projectToolingConsent: {
          version: 1,
          generation: randomUUID(),
          grants: [
            {
              family: 'claude',
              cwdRel: '.',
              loaderContract: CLAUDE_LOADER_CONTRACT,
              acceptedBy: owner,
              acceptedAt: new Date().toISOString(),
              fingerprint: toolingFingerprint(
                binding,
                await captureProjectTooling(root, '', binding),
                key,
              ),
            },
          ],
        },
      };
      const c = ctx();
      c.db = {
        transaction: async (fn: any) => fn(c.db),
        select: () => ({ from: () => ({ where: () => ({ for: async () => [] }) }) }),
        query: {
          ...c.db.query,
          cliProviders: {
            findFirst: async () => ({
              name: 'claude-code',
              envVars: { PLUGIN_PROVIDER_LAUNCH: 'provider-value' },
            }),
          },
          taskEvents: { findMany: async () => [] },
          tasks: {
            findFirst: async () => ({ userId: owner, repositoryId: repoId, envTemplateId: null }),
          },
          repositories: { findFirst: async () => row },
        },
        insert: () => ({ values: async () => {} }),
      } as never;
      resolveInvocationRepoMount.mockResolvedValue({
        repoMount: { source: root, target: '/haive/workdir' },
        hasWorktree: false,
        hasRepo: true,
      });
      runInSandbox.mockReset();
      runInSandbox
        .mockImplementationOnce(async () => {
          await writeFile(file, source + ' ');
          return { exitCode: 0, stdout: '', stderr: '' };
        })
        .mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
      const args = detectedWith(null);
      args.detected.commands.push({
        description: 'Install plugin',
        command: 'claude',
        args: ['plugin', 'install', 'x'],
      });
      await installPluginsStep.apply(c, args);
      expect(runInSandbox).toHaveBeenCalledTimes(2);
      const owned = (spec: any) =>
        JSON.parse(
          spec.extraFiles.find((f: any) => f.containerPath === '/haive/claude-policy/settings.json')
            .content,
        );
      expect(owned(runInSandbox.mock.calls[0]![0]).hooks.SessionStart[0].hooks[0].command).toBe(
        'echo approved',
      );
      expect(owned(runInSandbox.mock.calls[0]![0]).env).toBeUndefined();
      expect(runInSandbox.mock.calls[0]![0].env.PLUGIN_PROVIDER_LAUNCH).toBe('provider-value');
      expect(owned(runInSandbox.mock.calls[1]![0]).hooks).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it('records the PHP plugin it left out, so a partial install is not read as a ready bridge', async () => {
    runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

    const out = await installPluginsStep.apply(ctx(), detectedWith(TREE_REL));

    expect(out).toMatchObject({ skipped: false, missingDrupalLsp: TREE_REL });
  });

  it('labels each install container with the task, so Stop and the reaper find it', async () => {
    runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

    await installPluginsStep.apply(ctx(), detectedWith(null));

    expect(runInSandbox).toHaveBeenCalled();
    for (const call of runInSandbox.mock.calls) {
      expect(call[1]).toMatchObject({ taskId: ctx().taskId });
    }
  });

  it('mounts the .haive-data boundary the agent sandboxes get, under the repository mount', async () => {
    runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    const repoMount = { source: 'haive_repos', target: '/haive/workdir', subpath: 'u/r/wt' };
    const boundary = [
      {
        source: 'haive_repos',
        target: '/haive/workdir/.haive-data',
        subpath: 'u/r/wt/.haive-data',
        readOnly: true,
      },
      {
        source: 'haive_repos',
        target: '/haive/workdir/.haive-data/learnings',
        subpath: 'u/r/wt/.haive-data/learnings',
      },
    ];
    resolveInvocationRepoMount.mockResolvedValue({ repoMount, hasWorktree: true, hasRepo: true });
    haiveDataBoundary.mockResolvedValue(boundary);

    await installPluginsStep.apply(ctx(), detectedWith(null));

    expect(haiveDataBoundary).toHaveBeenCalledWith(repoMount, { hasRepo: true });
    expect(runInSandbox).toHaveBeenCalled();
    for (const call of runInSandbox.mock.calls) {
      expect(call[1].extraMounts).toEqual([...boundary, repoMount]);
    }
  });

  it('keeps .haive/worktrees read-only for a repository root mount, ahead of the repository mount', async () => {
    runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    const repoMount = { source: 'haive_repos', target: '/haive/workdir', subpath: 'u/r' };
    const boundary = [
      {
        source: 'haive_repos',
        target: '/haive/workdir/.haive-data',
        subpath: 'u/r/.haive-data',
        readOnly: true,
      },
    ];
    const worktrees = [
      {
        source: 'haive_repos',
        target: '/haive/workdir/.haive/worktrees',
        subpath: 'u/r/.haive/worktrees',
        readOnly: true,
      },
    ];
    resolveInvocationRepoMount.mockResolvedValue({ repoMount, hasWorktree: false, hasRepo: true });
    haiveDataBoundary.mockResolvedValue(boundary);
    worktreesBoundary.mockResolvedValue(worktrees);

    await installPluginsStep.apply(ctx(), detectedWith(null));

    expect(worktreesBoundary).toHaveBeenCalledWith(repoMount, {
      hasWorktree: false,
      hasRepo: true,
    });
    expect(runInSandbox).toHaveBeenCalled();
    for (const call of runInSandbox.mock.calls) {
      expect(call[1].extraMounts).toEqual([...boundary, ...worktrees, repoMount]);
    }
  });

  it.each(['claude-code', 'codex'] as const)(
    'mounts %s task auth volumes writable, so an install stays in them',
    async (name) => {
      const { resolveTaskAuthMounts } = await import('../../../sandbox/task-auth-volume.js');
      resolveAuthMounts.mockResolvedValue(resolveTaskAuthMounts(name, 'task-1'));
      runInSandbox.mockReset();
      runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

      await installPluginsStep.apply(ctx(), detectedWith(null));

      expect(runInSandbox).toHaveBeenCalledTimes(1);
      const extra = runInSandbox.mock.calls[0]![1].extraMounts as Record<string, unknown>[];
      const auth = extra.filter((m) => m.kind === 'auth');
      expect(auth).toHaveLength(2);
      for (const mount of auth) {
        expect(mount.readOnly).toBe(false);
        expect('privateCopy' in mount).toBe(false);
        expect('codexSharedCredentials' in mount).toBe(false);
      }
    },
  );

  it('records nothing missing after a full install', async () => {
    runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });

    const out = await installPluginsStep.apply(ctx(), detectedWith(null));

    expect(out).toMatchObject({ skipped: false, missingDrupalLsp: null });
  });
});

describe('01b-install-plugins apply: the network a CLI run gets', () => {
  const PROVIDER_POLICY = { mode: 'allowlist', domains: ['provider.example'], ips: [] };
  const TASK_POLICY = { mode: 'allowlist', domains: ['task.example'], ips: [] };

  function allowlistCtx(taskEgress: unknown): Ctx {
    return {
      ...ctx(),
      db: {
        query: {
          cliProviders: {
            findFirst: async () => ({
              id: 'provider-1',
              name: 'claude-code',
              wrapperPath: null,
              executablePath: null,
              networkPolicy: PROVIDER_POLICY,
              egressDomains: ['extra.example'],
            }),
          },
          tasks: {
            findFirst: async () => ({ metadata: taskEgress ? { egress: taskEgress } : {} }),
          },
        },
      },
    } as unknown as Ctx;
  }

  async function runApply(taskEgress: unknown) {
    loadConfiguredLspLanguages.mockResolvedValue(['typescript', 'php-extended']);
    resolveInvocationRepoMount.mockResolvedValue({
      repoMount: { source: 'haive_repos', target: '/haive/workdir', subpath: basename(template) },
      hasWorktree: false,
      hasRepo: true,
    });
    runInSandbox.mockReset();
    runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    const c = allowlistCtx(taskEgress);
    const detected = await installPluginsStep.detect!(c);
    await installPluginsStep.apply(c, { detected } as unknown as Parameters<
      typeof installPluginsStep.apply
    >[1]);
    return detected.commands;
  }

  it("runs every command under the task's network override, as an agent run does", async () => {
    const commands = await runApply(TASK_POLICY);

    expect(runInSandbox).toHaveBeenCalledTimes(commands.length);
    for (const call of runInSandbox.mock.calls) {
      expect(call[1]).toMatchObject({ networkPolicy: TASK_POLICY });
    }
  });

  it('falls back to the provider policy when the task carries no override', async () => {
    await runApply(null);

    for (const call of runInSandbox.mock.calls) {
      expect(call[1]).toMatchObject({ networkPolicy: PROVIDER_POLICY });
    }
  });

  it("allows the CLI's own hosts plus each command's own hosts", async () => {
    const commands = await runApply(TASK_POLICY);

    expect(commands.length).toBeGreaterThan(0);
    commands.forEach((cmd, i) => {
      const egress = (runInSandbox.mock.calls[i]![1] as { egressDomains?: string[] }).egressDomains;
      expect(egress).toEqual(expect.arrayContaining(['api.anthropic.com', 'extra.example']));
      expect(egress).toEqual(expect.arrayContaining(cmd.egressDomains ?? []));
    });
    const marketplace = commands.findIndex((c) => c.args.includes('Piebald-AI/claude-code-lsps'));
    expect(marketplace).toBeGreaterThanOrEqual(0);
    const marketplaceEgress = (
      runInSandbox.mock.calls[marketplace]![1] as { egressDomains?: string[] }
    ).egressDomains;
    expect(marketplaceEgress).toContain('github.com');
  });

  it('adds nothing to a local-path marketplace command beyond the CLI hosts', async () => {
    const commands = await runApply(TASK_POLICY);

    const local = commands.findIndex((c) => c.description.includes('local drupal-lsp'));
    expect(local).toBeGreaterThanOrEqual(0);
    const egress = (runInSandbox.mock.calls[local]![1] as { egressDomains?: string[] })
      .egressDomains;
    expect(egress).not.toContain('github.com');
  });
});

describe('contract-2 plugin evidence binding', () => {
  function composedContext() {
    const c = ctx();
    const provider = {
      id: 'provider-1',
      name: 'claude-code',
      wrapperPath: null,
      executablePath: null,
      envVars: null as Record<string, string> | null,
    };
    c.db = {
      query: {
        tasks: { findFirst: async () => ({ envTemplateId: 'env', metadata: null }) },
        envTemplates: {
          findFirst: async () => ({
            declaredDeps: { lspInstallContractVersion: 2, lspServers: ['vtsls'] },
          }),
        },
        cliProviders: { findFirst: async () => provider },
      },
    } as unknown as Ctx['db'];
    loadConfiguredLspLanguages.mockResolvedValue(['typescript']);
    runInSandbox.mockClear();
    runInSandbox.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    return { c, provider };
  }
  it('binds an installed contract-2 result to the provider configuration', async () => {
    const { c } = composedContext();
    const detected = await installPluginsStep.detect!(c);
    const out = await installPluginsStep.apply(c, {
      detected,
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
    expect(out.composedLspProviderHash).toMatch(/^[a-f0-9]{64}$/);
    expect(out.composedLspFilesHash).toBeNull();
    expect(out.skipped).toBe(false);
  });
  it('keeps plugin provider headers off Docker argv and in the child env', async () => {
    const { c, provider } = composedContext();
    const value = randomBytes(16).toString('hex');
    provider.envVars = { ANTHROPIC_CUSTOM_HEADERS: value };
    await installPluginsStep.apply(c, {
      detected: await installPluginsStep.detect!(c),
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
    expect(runInSandbox.mock.calls.length).toBeGreaterThan(0);
    const { runInSandbox: realRun } = await vi.importActual<
      typeof import('../../../sandbox/sandbox-runner.js')
    >('../../../sandbox/sandbox-runner.js');
    for (const [spec] of runInSandbox.mock.calls) {
      dockerBoundary.calls.length = 0;
      await realRun(
        {
          command: spec.command,
          args: spec.args,
          env: spec.env,
          privateEnvNames: spec.privateEnvNames,
        },
        { image: 'local-fixture' },
      );
      const call = dockerBoundary.calls.find((c) => ['run', 'create'].includes(c.args[0]!));
      expect(call).toBeDefined();
      expect(call!.args.includes('ANTHROPIC_CUSTOM_HEADERS')).toBe(true);
      expect(call!.args[call!.args.indexOf('ANTHROPIC_CUSTOM_HEADERS') - 1]).toBe('-e');
      expect(call!.args.join('\0').includes(value)).toBe(false);
      expect(call!.env.ANTHROPIC_CUSTOM_HEADERS === value).toBe(true);
    }
  });
  it('refuses a provider changed while the plugin form was parked', async () => {
    const { c, provider } = composedContext();
    const detected = await installPluginsStep.detect!(c);
    provider.envVars = { OTHER: 'changed' };
    await expect(
      installPluginsStep.apply(c, {
        detected,
        formValues: {},
        iteration: 0,
        previousIterations: [],
      }),
    ).rejects.toThrow(/changed since detection/);
    expect(runInSandbox).not.toHaveBeenCalled();
  });
  it('keeps a worker-only usage grant typed into the plain env out of the sandbox env', async () => {
    const { c, provider } = composedContext();
    const grant = randomBytes(16).toString('hex');
    provider.envVars = { CLAUDE_USAGE_OAUTH: grant, KEEP_ME: 'k' };
    const detected = await installPluginsStep.detect!(c);
    await installPluginsStep.apply(c, {
      detected,
      formValues: {},
      iteration: 0,
      previousIterations: [],
    });
    expect(runInSandbox.mock.calls.length > 0).toBe(true);
    const env = (runInSandbox.mock.calls[0]![0] as { env: Record<string, string> }).env;
    expect(Object.keys(env).includes('CLAUDE_USAGE_OAUTH')).toBe(false);
    expect(Object.values(env).includes(grant)).toBe(false);
    expect(env.KEEP_ME).toBe('k');
    expect(env).not.toHaveProperty('GROK_CLAUDE_HOOKS_ENABLED');
    expect(Object.keys(provider.envVars).includes('CLAUDE_USAGE_OAUTH')).toBe(true);
  });
});
