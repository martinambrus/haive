import { posix } from 'node:path';
import { lstatNoFollow, readdirNoFollow, readFileNoFollow } from '@haive/shared/fs-safe';
import { WORKER_REPO_STORAGE_ROOT } from '../../../repo/worktree-git-boundary.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import { dropMasksUnderAgentDirs } from '../../../queues/cli-exec/agent-definition-mask.js';
import { protectGrokProjectSettings } from '../../../queues/cli-exec/grok-project-settings.js';
import { protectClaudeProjectSettings } from '../../../queues/cli-exec/claude-project-settings.js';
import { currentPhpPluginFilesHash, lspProviderIdentity } from '../../../lsp/composed-evidence.js';
import { getTaskEnvTemplate } from '../env-replicate/_shared.js';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { appendStepWarning } from '../../step-ownership.js';
import { hasWorkspaceEntry } from '../../workspace-probe.js';
import { DRUPAL_LSP_FILES, wantsLocalPhpLsp } from '../onboarding/07-generate-files.js';
import { resolveDdevWorkspace } from './_task-meta.js';
import { cliAdapterRegistry } from '../../../cli-adapters/registry.js';
import type { LspLanguage, PluginInstallCommand } from '../../../cli-adapters/types.js';
import { loadConfiguredLspLanguages } from '../../../lsp/configured-lsp.js';
import {
  runInSandbox,
  SANDBOX_WORKDIR,
  finalSandboxEnvironmentNames,
} from '../../../sandbox/sandbox-runner.js';
import type { DockerVolumeMount } from '../../../sandbox/docker-runner.js';
import {
  loadProviderRuntimeConfig,
  resolveAuthMounts,
  resolveInvocationRepoMount,
} from '../../../queues/cli-exec-queue.js';
import { resolveSecretMasks } from '../../../queues/cli-exec/secret-mask.js';
import { repoGitDataBoundary } from '../../../queues/cli-exec/gitfile-mask.js';
import { haiveDataBoundary } from '../../../queues/cli-exec/haive-data-boundary.js';
import { worktreesBoundary } from '../../../queues/cli-exec/worktrees-boundary.js';
import { providerPlainEnv } from '../../../secrets/provider-secrets.js';

const GROK_PHP_BASE = '.claude/plugins/drupal-php-lsp';
const GROK_PHP_WARNING =
  `The PHP LSP plugin in ${GROK_PHP_BASE} differs from Haive's template. ` +
  "Restore Haive's files through an onboarding upgrade or from the template, then commit them. " +
  'Until then, Grok runs without PHP LSP.';

/** Per-CLI project-scope plugin directory for drupal-php-lsp. Must match the
 *  DRUPAL_LSP_TARGET_BASES in onboarding step 07. */
const DRUPAL_LSP_BASE_BY_PROVIDER: Record<string, string> = {
  'claude-code': '.claude/plugins/drupal-php-lsp',
  zai: '.claude/plugins/drupal-php-lsp',
  ollama: '.claude/plugins/drupal-php-lsp',
  muse: '.claude/plugins/drupal-php-lsp',
  // grok deliberately reuses the .claude path rather than getting a .grok copy:
  // `grok plugin marketplace add <folder>` takes ANY local folder, and grok reads
  // the Claude plugin format natively (verified against grok 1.0.3). A second
  // target base would mean step 07 writing a duplicate plugin tree into every
  // repo, new onboarding_artifacts rows, and a template-manifest entry — all to
  // produce byte-identical files.
  grok: GROK_PHP_BASE,
  openrouter: '.claude/plugins/drupal-php-lsp',
};

interface InstallPluginsDetect {
  composedLspProviderHash?: string;
  providerName: string | null;
  providerSupportsPlugins: boolean;
  lspLanguages: LspLanguage[];
  drupalLspPath: string | null;
  missingDrupalLsp?: string | null;
  drupalLspWarning?: string;
  commands: PluginInstallCommand[];
  skip: boolean;
  skipReason: string | null;
}

type PluginTree = 'match' | 'missing' | 'different';

async function grokPhpTree(workspace: string): Promise<PluginTree> {
  const { anchor, prefix } = workspaceAnchor(workspace);
  const base = prefix + GROK_PHP_BASE;
  const root = await lstatNoFollow(anchor, base, { strict: true }).catch(() => undefined);
  if (root === null) return 'missing';
  if (root?.kind !== 'directory') return 'different';

  // Walk only directories named by the template. Each listing is capped at its exact
  // child count, so even an extra empty directory makes the comparison fail.
  const children = new Map<string, Set<string>>();
  for (const { rel, content } of DRUPAL_LSP_FILES) {
    if (!rel.startsWith(GROK_PHP_BASE + '/')) continue;
    const file = prefix + rel;
    for (let child = file; child !== base; child = posix.dirname(child)) {
      const parent = posix.dirname(child);
      const names = children.get(parent) ?? new Set<string>();
      names.add(posix.basename(child));
      children.set(parent, names);
    }
    const entry = await lstatNoFollow(anchor, file);
    if (entry?.kind !== 'file' || entry.stats.nlink !== 1) return 'different';
    // Onboarding and template upgrades both terminate the JSON with a newline.
    const expected = Buffer.from(content + '\n');
    const read = await readFileNoFollow(anchor, file, { maxBytes: expected.length });
    if (!read || read.truncated || !read.data.equals(expected)) return 'different';
  }
  for (const [dir, names] of children) {
    const entries = await readdirNoFollow(anchor, dir, {
      maxEntries: names.size,
      strictNames: true,
    });
    if (entries?.length !== names.size || entries.some((entry) => !names.has(entry.name)))
      return 'different';
  }
  return children.size ? 'match' : 'different';
}

async function drupalLspTreeInWorktree(
  ctx: StepContext,
  base: string,
  grok: boolean,
): Promise<PluginTree> {
  const workspace = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
  if (workspace === null) return 'missing';
  if (grok) return grokPhpTree(workspace.workspace);
  const files = DRUPAL_LSP_FILES.filter((file) => file.rel.startsWith(`${base}/`));
  const present = await Promise.all(
    files.map((file) => hasWorkspaceEntry(workspace.workspace, file.rel)),
  );
  return files.length > 0 && present.every(Boolean) ? 'match' : 'missing';
}

interface InstallPluginsApply {
  composedLspProviderHash?: string;
  composedLspFilesHash?: string | null;
  skipped: boolean;
  skipReason: string | null;
  missingDrupalLsp?: string | null;
  drupalLspWarning?: string;
  executed: { description: string; exitCode: number; stdoutTail: string; stderrTail: string }[];
}

async function withoutGrokPhp(
  ctx: StepContext,
  executed: InstallPluginsApply['executed'],
): Promise<InstallPluginsApply> {
  await appendStepWarning(ctx.db, ctx.taskStepId, GROK_PHP_WARNING);
  return {
    skipped: executed.length === 0,
    skipReason: executed.length === 0 ? GROK_PHP_WARNING : null,
    // Both readiness checks use missingDrupalLsp for an omitted PHP bridge.
    missingDrupalLsp: GROK_PHP_BASE,
    drupalLspWarning: GROK_PHP_WARNING,
    executed,
  };
}

export { parseConfiguredLspLanguages } from '../../../lsp/configured-lsp.js';

export const installPluginsStep: StepDefinition<InstallPluginsDetect, InstallPluginsApply> = {
  metadata: {
    id: '01b-install-plugins',
    workflowType: 'workflow',
    index: 1.2,
    title: 'Install CLI plugins',
    description:
      'Installs CLI plugins (LSP marketplace + drupal-php-lsp) into the task sandbox. Runs once per task because CLI selection can change between tasks.',
    requiresCli: false,
    providerSensitive: true,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    if (!ctx.cliProviderId) return false;
    const provider = await ctx.db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, ctx.cliProviderId),
      columns: { name: true },
    });
    if (!provider) return false;
    if (!cliAdapterRegistry.has(provider.name)) return false;
    const adapter = cliAdapterRegistry.get(provider.name);
    return (
      adapter.supportsLsp &&
      adapter.supportsPlugins &&
      typeof adapter.buildPluginInstallCommands === 'function'
    );
  },

  async detect(ctx: StepContext): Promise<InstallPluginsDetect> {
    if (!ctx.cliProviderId) {
      return {
        providerName: null,
        providerSupportsPlugins: false,
        lspLanguages: [],
        drupalLspPath: null,
        commands: [],
        skip: true,
        skipReason: 'No CLI provider selected for this task',
      };
    }
    const provider = await ctx.db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, ctx.cliProviderId),
    });
    if (!provider) {
      return {
        providerName: null,
        providerSupportsPlugins: false,
        lspLanguages: [],
        drupalLspPath: null,
        commands: [],
        skip: true,
        skipReason: `CLI provider ${ctx.cliProviderId} not found`,
      };
    }
    if (!cliAdapterRegistry.has(provider.name)) {
      return {
        providerName: provider.name,
        providerSupportsPlugins: false,
        lspLanguages: [],
        drupalLspPath: null,
        commands: [],
        skip: true,
        skipReason: `No adapter registered for ${provider.name}`,
      };
    }
    const adapter = cliAdapterRegistry.get(provider.name);
    if (!adapter.supportsLsp || !adapter.supportsPlugins || !adapter.buildPluginInstallCommands) {
      return {
        providerName: provider.name,
        providerSupportsPlugins: false,
        lspLanguages: [],
        drupalLspPath: null,
        commands: [],
        skip: true,
        skipReason: `${provider.name} does not expose Haive LSP plugin support`,
      };
    }

    const lspLanguages = await loadConfiguredLspLanguages(ctx.db, ctx.taskId);
    const lspTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    const composedLspProviderHash =
      lspTemplate?.declaredDeps?.lspInstallContractVersion === 2
        ? lspProviderIdentity(provider)
        : undefined;

    const sandboxWorkdir = SANDBOX_WORKDIR;
    const drupalRelBase = wantsLocalPhpLsp(lspLanguages)
      ? (DRUPAL_LSP_BASE_BY_PROVIDER[provider.name] ?? null)
      : null;
    // Only onboarding step 07 writes this tree and the sandbox mounts just the task worktree:
    // a missing or partial tree makes the plugin commands fail and takes the whole task down.
    const tree =
      drupalRelBase === null
        ? null
        : await drupalLspTreeInWorktree(ctx, drupalRelBase, provider.name === 'grok');
    const drupalLspPath = tree === 'match' ? `${sandboxWorkdir}/${drupalRelBase}` : null;
    const missingDrupalLsp =
      drupalRelBase !== null && drupalLspPath === null ? drupalRelBase : null;

    const pluginOpts: Parameters<NonNullable<typeof adapter.buildPluginInstallCommands>>[1] = {
      repoRoot: sandboxWorkdir,
      lspLanguages,
    };
    if (drupalLspPath) pluginOpts.drupalLspPath = drupalLspPath;

    const commands = adapter.buildPluginInstallCommands(provider, pluginOpts);

    const skipReason =
      tree === 'different'
        ? GROK_PHP_WARNING
        : missingDrupalLsp
          ? `${missingDrupalLsp} is missing or incomplete in this task's worktree, so the PHP LSP plugin is not installed`
          : 'No plugins to install';
    const skip = commands.length === 0;
    return {
      ...(composedLspProviderHash ? { composedLspProviderHash } : {}),
      providerName: provider.name,
      providerSupportsPlugins: true,
      lspLanguages,
      drupalLspPath,
      missingDrupalLsp,
      ...(tree === 'different' ? { drupalLspWarning: GROK_PHP_WARNING } : {}),
      commands,
      skip,
      skipReason: skip ? skipReason : null,
    };
  },

  form(_ctx, detected): FormSchema | null {
    if (detected.skip) return null;
    const summary = detected.commands.map((c) => `  - ${c.description}`).join('\n');
    return {
      title: 'Install CLI plugins',
      description: [
        `CLI: ${detected.providerName}`,
        detected.lspLanguages.length > 0
          ? `LSP languages: ${detected.lspLanguages.join(', ')}`
          : 'No LSP languages selected',
        detected.drupalLspPath ? `Drupal-LSP local marketplace: ${detected.drupalLspPath}` : null,
        detected.drupalLspWarning ??
          (detected.missingDrupalLsp
            ? `PHP LSP plugin not installed: ${detected.missingDrupalLsp} is missing or incomplete in this task's worktree`
            : null),
        '',
        `Will run ${detected.commands.length} command(s):`,
        summary,
      ]
        .filter(Boolean)
        .join('\n'),
      fields: [],
      submitLabel: 'Install plugins',
    };
  },

  async apply(ctx, args): Promise<InstallPluginsApply> {
    const detected = args.detected;
    if (detected.skip) {
      if (detected.drupalLspWarning) return withoutGrokPhp(ctx, []);
      return { skipped: true, skipReason: detected.skipReason, executed: [] };
    }
    if (!ctx.cliProviderId) {
      return {
        skipped: true,
        skipReason: 'No CLI provider selected',
        executed: [],
      };
    }

    const provider = await ctx.db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, ctx.cliProviderId),
    });
    if (!provider) {
      throw new Error(`CLI provider ${ctx.cliProviderId} not found`);
    }
    const envTemplate = await getTaskEnvTemplate(ctx.db, ctx.taskId);
    const composed = envTemplate?.declaredDeps?.lspInstallContractVersion === 2;
    if (
      composed &&
      (detected.composedLspProviderHash !== lspProviderIdentity(provider) ||
        JSON.stringify([...detected.lspLanguages].sort()) !==
          JSON.stringify([...(await loadConfiguredLspLanguages(ctx.db, ctx.taskId))].sort()))
    )
      throw new Error('LSP plugin inputs changed since detection; Retry 01b');
    const grok = provider.name === 'grok' || detected.providerName === 'grok';
    // Grok checks the exact template at install time. A separate strict hash read
    // would fail the whole step on an unreadable copy before it could warn.
    const hashPhpFiles = composed && !grok && detected.drupalLspPath;
    const initialFilesHash = hashPhpFiles
      ? await currentPhpPluginFilesHash(ctx.db, ctx.taskId)
      : null;
    const runtime = await loadProviderRuntimeConfig(ctx.db, provider.id, ctx.taskId);
    const sandboxImage = runtime.sandboxImage;
    // Per-invocation isolation: mount only the feature worktree at the workdir root.
    const { repoMount, hasWorktree, hasRepo } = await resolveInvocationRepoMount(
      ctx.db,
      ctx.taskId,
    );
    const sandboxWorkdir = SANDBOX_WORKDIR;
    // The plugin installs must land in the task volume, so this container keeps it writable.
    const authMounts = (await resolveAuthMounts(ctx.db, provider, ctx.taskId, sandboxImage)).map(
      ({ privateCopy: _, codexSharedCredentials: _codex, ...mount }) => mount,
    );
    const gitData = await repoGitDataBoundary(repoMount, { hasWorktree, hasRepo });
    const mounts: DockerVolumeMount[] = [
      ...authMounts,
      ...gitData.mounts,
      ...(await haiveDataBoundary(repoMount, { hasRepo })),
      ...(await worktreesBoundary(repoMount, { hasWorktree, hasRepo })),
    ];
    if (repoMount) mounts.push(repoMount);

    // This step runs third-party plugin code against the mounted repo with network
    // access, but reaches runInSandbox directly rather than through exec-core, so it
    // used to receive neither mask. Same set exec-core applies: deny-listed secret
    // files, plus the git-data boundary the agent contract says must be unusable.
    const maskFiles = [
      ...(await resolveSecretMasks(ctx.db, ctx.taskId, repoMount)),
      ...gitData.masks,
    ];

    const executed: InstallPluginsApply['executed'] = [];
    // The form can stay open and remote installs can take time. Rebuild the two groups
    // separately so each local command checks the tree mounted for this invocation.
    let commands = detected.commands;
    let local: PluginInstallCommand[] = [];
    if (grok && detected.drupalLspPath) {
      const adapter = cliAdapterRegistry.get('grok');
      const remote = adapter.buildPluginInstallCommands!(provider, {
        repoRoot: sandboxWorkdir,
        lspLanguages: detected.lspLanguages,
      });
      local = adapter.buildPluginInstallCommands!(provider, {
        repoRoot: sandboxWorkdir,
        lspLanguages: [],
        drupalLspPath: sandboxWorkdir + '/' + GROK_PHP_BASE,
      });
      commands = [...remote, ...local];
    }
    for (const cmd of commands) {
      await ctx.emitProgress(cmd.description);
      // Labelled with the task so Stop and the boot reaper find the container.
      const runnerOptions: Parameters<typeof runInSandbox>[1] = {
        workdir: sandboxWorkdir,
        taskId: ctx.taskId,
      };
      if (sandboxImage) runnerOptions.image = sandboxImage;
      const grokPolicy = await protectGrokProjectSettings(
        () => ctx.db,
        ctx.taskId,
        repoMount,
        sandboxWorkdir,
        grok,
      );
      if (mounts.length || grokPolicy.mounts.length)
        runnerOptions.extraMounts = [...mounts, ...grokPolicy.mounts];
      if (runtime.networkPolicy) runnerOptions.networkPolicy = runtime.networkPolicy;
      runnerOptions.egressDomains = [
        ...new Set([...runtime.egressDomains, ...(cmd.egressDomains ?? [])]),
      ];
      const wrapperContent = provider.wrapperContent ?? undefined;
      const policy = await protectClaudeProjectSettings(
        () => ctx.db,
        ctx.taskId,
        repoMount,
        sandboxWorkdir,
        ['claude-code', 'zai', 'ollama', 'muse', 'openrouter'].includes(provider.name),
        [],
        sandboxImage,
        { finalEnv: finalSandboxEnvironmentNames(providerPlainEnv(provider)) },
      );
      if (policy.image) runnerOptions.image = policy.image;
      const runSpec: Parameters<typeof runInSandbox>[0] = {
        command: cmd.command,
        // Claude root options must precede plugin subcommands.
        args: [...policy.args, ...cmd.args],
        env: providerPlainEnv(provider),
        timeoutMs: 180_000,
      };
      if (wrapperContent) runSpec.wrapperContent = wrapperContent;
      const files = [
        ...policy.files,
        ...grokPolicy.files,
        ...dropMasksUnderAgentDirs(maskFiles, grokPolicy.mounts),
      ];
      if (files.length > 0) runSpec.extraFiles = files;
      if (local.includes(cmd)) {
        const workspace = repoMount?.subpath
          ? posix.join(WORKER_REPO_STORAGE_ROOT, repoMount.subpath)
          : ctx.repoPath;
        if (!repoMount || (await grokPhpTree(workspace)) !== 'match') {
          await ctx.emitProgress(GROK_PHP_WARNING);
          return withoutGrokPhp(ctx, executed);
        }
      }
      ctx.logger.info(
        { command: cmd.command, args: cmd.args, description: cmd.description },
        'running plugin install command in sandbox',
      );
      const result = await runInSandbox(runSpec, runnerOptions);

      const stdoutTail = result.stdout.slice(-1000);
      const stderrTail = result.stderr.slice(-1000);
      executed.push({
        description: cmd.description,
        exitCode: result.exitCode ?? -1,
        stdoutTail,
        stderrTail,
      });
      if (result.exitCode !== 0) {
        ctx.logger.warn(
          { command: cmd.command, exitCode: result.exitCode, stderrTail },
          'plugin install command failed',
        );
        throw new Error(
          `Plugin install failed (${cmd.description}): exit ${result.exitCode ?? 'unknown'}. ${stderrTail || stdoutTail || 'no output'}`,
        );
      }
    }

    if (detected.drupalLspWarning) return withoutGrokPhp(ctx, executed);
    if (composed) {
      const currentProvider = await ctx.db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider.id),
      });
      const currentFiles = hashPhpFiles
        ? await currentPhpPluginFilesHash(ctx.db, ctx.taskId)
        : null;
      if (
        !currentProvider ||
        lspProviderIdentity(currentProvider) !== lspProviderIdentity(provider) ||
        currentFiles !== initialFilesHash ||
        JSON.stringify([...detected.lspLanguages].sort()) !==
          JSON.stringify([...(await loadConfiguredLspLanguages(ctx.db, ctx.taskId))].sort())
      )
        throw new Error('LSP plugin inputs changed during installation; Retry 01b');
    }
    return {
      ...(composed
        ? {
            composedLspProviderHash: lspProviderIdentity(provider),
            composedLspFilesHash: initialFilesHash,
          }
        : {}),
      skipped: false,
      skipReason: null,
      missingDrupalLsp: detected.missingDrupalLsp ?? null,
      executed,
    };
  },
};
